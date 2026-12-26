"""一次性转写和名片识别的 HTTP 边界：先鉴权和归属检查，再按实际读取字节限制请求体。

服务端不保存录音（产品规则 R5）：没有上传、下载、录音清单或删除接口，
音频只在本次请求内存中经过解码检查和所选转写适配器。名片照片同样不保存（EA-09），
请求体是照片原始字节：不用 multipart，因为 Starlette 会把超过 1 MB 的表单文件写进临时文件。
"""

import json
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse

from app.modules.capture.application.card_recognition import (
    CARD_CONTENT_TYPE,
    MAX_CARD_IMAGE_BYTES,
    TransientCardRecognitionService,
)
from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.capture.application.transient_transcription import (
    TransientTranscriptionService,
    validate_audio,
)
from app.modules.identity.application.ports import Principal
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.presentation.dependencies import current_user
from app.presentation.rate_limit import CARD_RECOGNITION_LIMIT, TRANSCRIPTION_LIMIT

router = APIRouter(prefix="/api/v1", tags=["audio"])


async def authorize_conversation(
    request: Request, principal: Principal, conversation_id: UUID
) -> None:
    """在读取请求体前确认会话归属，避免未授权用户触发解码或模型调用。

    复用客户模块的短事务仓储：会话属于客户模块，归属规则只维护一份。
    不属于当前用户或不存在时统一抛 NotFound（404），不泄露他人会话是否存在。
    """
    if request.app.state.session_factory is None:
        raise HTTPException(503)
    unit = SqlLeadUnitOfWork(request.app.state.session_factory, principal.user_id)
    async with unit() as repo:
        await repo.conversation(conversation_id)


@router.post(
    "/conversations/{conversation_id}/transient-transcription",
    dependencies=[Depends(TRANSCRIPTION_LIMIT)],
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                kind: {"schema": {"type": "string", "format": "binary"}}
                for kind in ("audio/webm", "audio/mp4", "audio/ogg")
            },
        }
    },
)
async def transient_transcribe(
    conversation_id: UUID,
    request: Request,
    principal: Annotated[Principal, Depends(current_user)],
    stream: bool = Query(False),
):
    """先鉴权，再有界读取；所选适配器处理完毕即丢弃字节，不写 Storage 或数据库。"""
    await authorize_conversation(request, principal, conversation_id)
    if request.app.state.settings.stt_provider not in {"local_whisper", "dashscope_fun_asr"}:
        raise HTTPException(503)
    content = bytearray()
    async for chunk in request.stream():
        if len(content) + len(chunk) > MAX_AUDIO_BYTES:
            raise HTTPException(413)
        content.extend(chunk)
    handler = TransientTranscriptionService(
        request.app.state.audio_inspector, request.app.state.transcriber
    )
    kind = request.headers.get("content-type", "")
    if stream:
        # 422 必须在 SSE 响应开始前返回；其余运行期失败由 failed 事件交给页面。
        validate_audio(bytes(content), kind)

        async def events():
            async for event in handler.stream(bytes(content), kind):
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

        return StreamingResponse(
            events(), media_type="text/event-stream", headers={"Cache-Control": "no-store"}
        )
    return await handler.transcribe(bytes(content), kind)


def declared_card_length(header: str) -> int | None:
    """Content-Length 的值；没有或读不懂时为 None（之后照样边读边数）。

    超过 20 位直接算超限：位数极多时 ``int()`` 会抛 ValueError，请求就变成 500。
    """
    if not header.isdecimal():
        return None
    digits = header.lstrip("0")
    return MAX_CARD_IMAGE_BYTES + 1 if len(digits) > 20 else int(digits or "0")


@router.post(
    "/conversations/{conversation_id}/transient-card-recognition",
    dependencies=[Depends(CARD_RECOGNITION_LIMIT)],
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {CARD_CONTENT_TYPE: {"schema": {"type": "string", "format": "binary"}}},
        }
    },
)
async def transient_card_recognition(
    conversation_id: UUID,
    request: Request,
    response: Response,
    principal: Annotated[Principal, Depends(current_user)],
):
    """识别一张名片照片，返回文字；照片只在这次请求的内存里，处理完就丢弃。"""
    await authorize_conversation(request, principal, conversation_id)
    handler = TransientCardRecognitionService(
        request.app.state.card_recognizer, request.app.state.card_slots
    )
    response.headers["Cache-Control"] = "no-store"
    return await handler.recognize(
        request.stream(),
        request.headers.get("content-type", ""),
        declared_card_length(request.headers.get("content-length", "")),
    )

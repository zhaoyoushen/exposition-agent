"""一次性转写 HTTP 边界：先鉴权和归属检查，再按实际读取字节限制请求体。

服务端不保存录音（产品规则 R5）：没有上传、下载、录音清单或删除接口，
音频只在本次请求内存中经过解码检查和所选转写适配器。
"""

import json
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse

from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.capture.application.transient_transcription import (
    TransientTranscriptionService,
    validate_audio,
)
from app.modules.identity.application.ports import Principal
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.presentation.dependencies import current_user
from app.presentation.rate_limit import TRANSCRIPTION_LIMIT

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

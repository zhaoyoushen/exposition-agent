"""音频 HTTP 边界：先鉴权和归属检查，再按实际读取字节限制上传；不解析 multipart。"""

import json
import logging
from time import perf_counter
from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.capture.application.image_recognition import MAX_IMAGE_BYTES, validate_image
from app.modules.capture.application.service import AudioService, validate_audio
from app.modules.capture.application.transcription import TranscriptionService
from app.modules.capture.application.transient_transcription import TransientTranscriptionService
from app.modules.capture.infrastructure.dashscope_ocr import ImageRecognitionFailed
from app.modules.capture.infrastructure.repository import AudioUnitOfWork
from app.modules.identity.application.ports import Principal
from app.presentation.dependencies import current_user

router = APIRouter(prefix="/api/v1", tags=["audio"])
logger = logging.getLogger("uvicorn.error")


def audio_service(
    request: Request, principal: Annotated[Principal, Depends(current_user)]
) -> AudioService:
    if request.app.state.session_factory is None:
        raise HTTPException(503)
    return AudioService(
        AudioUnitOfWork(request.app.state.session_factory, principal.user_id),
        request.app.state.audio_storage,
        request.app.state.audio_inspector,
        request.app.state.settings.audio_retention_days,
    )


Service = Annotated[AudioService, Depends(audio_service)]


@router.post("/conversations/{conversation_id}/image-recognition")
async def recognize_image(
    conversation_id: UUID,
    request: Request,
    service: Service,
) -> dict:
    """先检查会话归属，再限量读图并调 OCR；只返回核对文字，不持久化图片。"""
    await service.authorize(conversation_id)
    content = bytearray()
    async for chunk in request.stream():
        if len(content) + len(chunk) > MAX_IMAGE_BYTES:
            raise HTTPException(413, detail="IMAGE_TOO_LARGE")
        content.extend(chunk)
    kind = validate_image(bytes(content), request.headers.get("content-type", ""))
    ocr_started = perf_counter()
    try:
        original_text = await request.app.state.image_recognizer.recognize(bytes(content), kind)
    except ImageRecognitionFailed as exc:
        return {"status": "failed", "original_text": None, "error_code": exc.code}
    ocr_ms = (perf_counter() - ocr_started) * 1000
    localize_started = perf_counter()
    try:
        localized_text = await request.app.state.image_recognizer.localize(original_text)
        localization_status = "succeeded"
    except ImageRecognitionFailed:
        # OCR 原文仍可人工编辑，不能因第二次模型调用失败丢失已识别内容。
        localized_text = original_text
        localization_status = "failed"
    logger.info(
        "image_recognition_timing request_id=%s ocr_ms=%.1f "
        "localization_ms=%.1f localization_status=%s",
        request.state.request_id,
        ocr_ms,
        (perf_counter() - localize_started) * 1000,
        localization_status,
    )
    return {
        "status": "succeeded",
        "original_text": original_text,
        "localized_text": localized_text,
        "localization_status": localization_status,
    }


def transcription_service(request: Request, audio: Service) -> TranscriptionService:
    return TranscriptionService(audio.unit, audio, request.app.state.transcriber)


Transcription = Annotated[TranscriptionService, Depends(transcription_service)]


class TranscriptMessage(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    content: str = Field(min_length=1, max_length=12000)


@router.get("/audio-assets/{audio_id}/transcription")
async def get_transcription(audio_id: UUID, service: Transcription) -> dict:
    return await service.get(audio_id)


@router.post("/audio-assets/{audio_id}/transcription")
async def transcribe(audio_id: UUID, service: Transcription) -> dict:
    raise HTTPException(410)


@router.post("/audio-assets/{audio_id}/message")
async def submit_transcript(
    audio_id: UUID, body: TranscriptMessage, service: Transcription
) -> dict:
    return await service.submit(audio_id, body.content)


@router.delete("/audio-assets/{audio_id}")
async def delete(audio_id: UUID, service: Service) -> dict:
    return await service.delete(audio_id)


@router.put(
    "/conversations/{conversation_id}/audio/{audio_id}",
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
async def upload(conversation_id: UUID, audio_id: UUID, request: Request, service: Service) -> dict:
    await service.authorize(conversation_id)
    raise HTTPException(410)


@router.post(
    "/conversations/{conversation_id}/transient-transcription",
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
    conversation_id: UUID, request: Request, service: Service, stream: bool = Query(False)
):
    """先鉴权，再有界读取；所选适配器处理完毕即丢弃字节，不写 Storage。"""
    await service.authorize(conversation_id)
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


@router.get("/conversations/{conversation_id}/audio")
async def list_audio(conversation_id: UUID, service: Service, offset: int = Query(0, ge=0)) -> dict:
    return await service.list(conversation_id, offset)


@router.get("/audio-assets/{audio_id}/content")
async def download(audio_id: UUID, service: Service) -> Response:
    raise HTTPException(410)

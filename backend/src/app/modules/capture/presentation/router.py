"""音频 HTTP 边界：先鉴权和归属检查，再按实际读取字节限制上传；不解析 multipart。"""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field

from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.capture.application.service import AudioService
from app.modules.capture.application.transcription import TranscriptionService
from app.modules.capture.infrastructure.repository import AudioUnitOfWork
from app.modules.identity.application.ports import Principal
from app.presentation.dependencies import current_user

router = APIRouter(prefix="/api/v1", tags=["audio"])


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
    return await service.transcribe(audio_id)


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
    content = bytearray()
    async for chunk in request.stream():
        if len(content) + len(chunk) > MAX_AUDIO_BYTES:
            raise HTTPException(413)
        content.extend(chunk)
    return await service.upload(
        conversation_id, audio_id, bytes(content), request.headers.get("content-type", "")
    )


@router.get("/conversations/{conversation_id}/audio")
async def list_audio(conversation_id: UUID, service: Service, offset: int = Query(0, ge=0)) -> dict:
    return await service.list(conversation_id, offset)


@router.get("/audio-assets/{audio_id}/content")
async def download(audio_id: UUID, service: Service) -> Response:
    content, kind = await service.download(audio_id)
    extension = {"audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg"}[kind]
    return Response(
        content,
        media_type=kind,
        headers={
            "Content-Disposition": f'attachment; filename="recording.{extension}"',
            "X-Content-Type-Options": "nosniff",
        },
    )

"""本地 Whisper small CPU INT8 适配器，实现现有 SpeechTranscriber 端口。

输入是已验证的音频字节与媒体类型，输出非空原始转写文本。不联网、不访问数据库。
每次请求使用受限子进程，超时或取消时结束进程；失败仅返回安全错误码。
"""

import asyncio
import json
import subprocess
import sys
import threading
from pathlib import Path
from time import monotonic

from app.modules.capture.application.contracts import TranscriptionFailed


class LocalWhisperTranscriber:
    """将阻塞的 CPU 推理移出事件循环，并限制同一 API 进程并发推理数。"""

    def __init__(self, model_path: str, *, threads: int = 4, language: str = "zh"):
        self.model_path = model_path
        self.threads = threads
        self.language = language
        self.model_id = f"faster-whisper-small-cpu-int8-{language}"
        self.slots = threading.BoundedSemaphore(1)

    async def transcribe(self, content: bytes, content_type: str) -> str:
        """返回 1–20000 字的原文；70 秒包含排队、模型加载、解码和推理。"""
        if content_type not in {"audio/webm", "audio/mp4", "audio/ogg"}:
            raise TranscriptionFailed("TRANSCRIPTION_UNAVAILABLE")
        if not self.model_path or not all(
            (Path(self.model_path) / name).is_file() for name in ("model.bin", "config.json")
        ):
            raise TranscriptionFailed("TRANSCRIPTION_NOT_CONFIGURED")
        cancelled = threading.Event()
        try:
            return await asyncio.to_thread(self._run, content, cancelled, monotonic() + 70)
        finally:
            # asyncio 取消 to_thread 不会中止其中的同步代码；线程在轮询中结束子进程。
            cancelled.set()

    def _run(self, content: bytes, cancelled: threading.Event, deadline: float) -> str:
        acquired = False
        process = None
        try:
            while not acquired:
                if cancelled.is_set() or monotonic() >= deadline:
                    raise TranscriptionFailed("TRANSCRIPTION_TIMEOUT")
                acquired = self.slots.acquire(timeout=0.1)
            process = subprocess.Popen(
                [
                    sys.executable,
                    "-I",
                    str(Path(__file__).with_name("local_whisper_worker.py")),
                    self.model_path,
                    str(self.threads),
                    self.language,
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            )
            payload = content
            while True:
                if cancelled.is_set() or monotonic() >= deadline:
                    raise TranscriptionFailed("TRANSCRIPTION_TIMEOUT")
                try:
                    output, _ = process.communicate(
                        input=payload, timeout=max(0.001, min(0.2, deadline - monotonic()))
                    )
                    break
                except subprocess.TimeoutExpired:
                    payload = None
            result = json.loads(output)
            if process.returncode != 0 or not isinstance(result, dict):
                raise TranscriptionFailed()
            value = result.get("text")
            if not isinstance(value, str) or not 0 < len(value.strip()) <= 20000:
                raise TranscriptionFailed("TRANSCRIPTION_INVALID_TEXT")
            return value.strip()
        except (OSError, ValueError, UnicodeDecodeError):
            raise TranscriptionFailed() from None
        finally:
            if process is not None:
                if process.poll() is None:
                    process.kill()
                process.communicate()
            if acquired:
                self.slots.release()

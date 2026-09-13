"""有界解码子进程；线程桥接支持 Windows Uvicorn reload 的 SelectorEventLoop。"""

import asyncio
import json
import subprocess
import sys
import threading
from pathlib import Path
from time import monotonic

from app.modules.capture.application.contracts import InspectionUnavailable
from app.shared.domain.errors import InvalidInput


class ProcessAudioInspector:
    def __init__(self, *, timeout: float = 20):
        self.timeout = timeout
        self.slots = threading.BoundedSemaphore(2)

    async def inspect(self, content: bytes, kind: str) -> int:
        """返回 duration_ms，无数据库副作用。to_thread 不自动取消线程，因此通过
        标志让线程在下一轮询杀死并回收进程；20 秒包含等候名额，类似 C# 进程取消意图。
        """
        cancelled = threading.Event()
        try:
            return await asyncio.to_thread(
                self._run, content, kind, cancelled, monotonic() + self.timeout
            )
        finally:
            cancelled.set()

    def _run(self, content: bytes, kind: str, cancelled: threading.Event, deadline: float) -> int:
        acquired = False
        process = None
        try:
            while not acquired:
                if cancelled.is_set() or monotonic() >= deadline:
                    raise InspectionUnavailable()
                acquired = self.slots.acquire(timeout=0.1)
            process = subprocess.Popen(
                [sys.executable, "-I", str(Path(__file__).with_name("inspect_worker.py")), kind],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
            )
            payload = content
            while True:
                if cancelled.is_set() or monotonic() >= deadline:
                    raise InspectionUnavailable()
                try:
                    output, _ = process.communicate(
                        input=payload, timeout=max(0.001, min(0.2, deadline - monotonic()))
                    )
                    break
                except subprocess.TimeoutExpired:
                    payload = None
            result = json.loads(output)
            if process.returncode != 0 or result.get("error") == "UNAVAILABLE":
                raise InspectionUnavailable()
            duration = result.get("duration_ms")
            if result.get("error") or type(duration) is not int or not 0 < duration <= 180500:
                raise InvalidInput(
                    "录音无法解码或不符合要求：须为单音轨、单声道或双声道，时长不超过 3 分钟。"
                )
            return duration
        except (OSError, ValueError):
            raise InspectionUnavailable() from None
        finally:
            if process is not None:
                if process.poll() is None:
                    process.kill()
                process.communicate()
            if acquired:
                self.slots.release()

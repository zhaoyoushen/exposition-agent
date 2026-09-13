"""真实编解码与有界子进程校验回归。"""

import asyncio
import subprocess
import time

import pytest
from audio_samples import make_audio

from app.modules.capture.application.contracts import InspectionUnavailable
from app.modules.capture.infrastructure.inspect_worker import inspect as inspect_audio
from app.modules.capture.infrastructure.inspector import ProcessAudioInspector
from app.shared.domain.errors import InvalidInput


@pytest.mark.parametrize("kind", ["webm", "ogg", "mp4"])
def test_real_formats(kind):
    assert 990 <= inspect_audio(make_audio(kind=kind), "audio/" + kind) <= 1100


def test_duration_limit():
    assert inspect_audio(make_audio(180), "audio/webm") <= 180500
    with pytest.raises(ValueError):
        inspect_audio(make_audio(181), "audio/webm")


def test_real_subprocess_and_invalid_content():
    async def run():
        inspector = ProcessAudioInspector()
        assert 990 <= await inspector.inspect(make_audio(), "audio/webm") <= 1100
        with pytest.raises(InvalidInput):
            await inspector.inspect(b"\x1a\x45\xdf\xa3broken", "audio/webm")
        with pytest.raises(InspectionUnavailable):
            await ProcessAudioInspector(timeout=0).inspect(make_audio(), "audio/webm")

    with asyncio.Runner(loop_factory=asyncio.SelectorEventLoop) as runner:
        runner.run(run())


def test_timeout_kills_and_reaps_worker(monkeypatch):
    class HungProcess:
        killed = False
        reaped = False

        def communicate(self, input=None, timeout=None):
            if self.killed:
                self.reaped = True
                return b"", b""
            time.sleep(0.01)
            raise subprocess.TimeoutExpired("worker", timeout)

        def poll(self):
            return -1 if self.killed else None

        def kill(self):
            self.killed = True

    process = HungProcess()
    monkeypatch.setattr(subprocess, "Popen", lambda *args, **kwargs: process)
    with pytest.raises(InspectionUnavailable):
        asyncio.run(ProcessAudioInspector(timeout=0.05).inspect(b"audio", "audio/webm"))
    assert process.killed and process.reaped

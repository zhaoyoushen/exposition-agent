"""一次性转写的容器与大小校验；只检查字节头，不替代解码或手机麦克风验收。"""

import pytest
from audio_samples import make_audio

from app.modules.capture.application.contracts import MAX_AUDIO_BYTES
from app.modules.capture.application.transient_transcription import validate_audio
from app.shared.domain.errors import InvalidInput

CONTENT = make_audio()


@pytest.mark.parametrize(
    "data,kind",
    [
        (b"", "audio/webm"),
        (b"hello", "audio/webm"),
        (CONTENT, "audio/mp4"),
        (CONTENT, "text/html"),
        (CONTENT + b"x" * MAX_AUDIO_BYTES, "audio/webm"),
    ],
    ids=["empty", "bad-header", "mime-mismatch", "unsupported", "oversize"],
)
def test_invalid_container_and_size(data, kind):
    with pytest.raises(InvalidInput):
        validate_audio(data, kind)


def test_container_checks_are_not_full_decoding():
    assert validate_audio(CONTENT, "audio/webm;codecs=opus") == "audio/webm"
    assert validate_audio(b"\x00\x00\x00\x14ftypM4A ", "audio/mp4") == "audio/mp4"
    assert validate_audio(b"OggSheader", "audio/ogg") == "audio/ogg"

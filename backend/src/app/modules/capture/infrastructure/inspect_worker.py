"""独立解码进程：stdin 为有限音频字节，stdout 仅为安全 JSON，不访问业务凭证。

按解码样本与时间戳跨度取最大时长，不信任容器自报 duration。
无音轨、多轨、视频、解码错误或超过 180 秒加 0.5 秒封装余量时拒绝。
进程隔离用于超时终止与故障隔离，并不等同操作系统安全沙箱。
"""

import io
import json
import math
import sys

MAX_SECONDS = 180.5
FORMATS = {"audio/webm": "matroska", "audio/mp4": "mov", "audio/ogg": "ogg"}


def inspect(content: bytes, kind: str) -> int:
    """返回解码时长毫秒；异常由 main 转成安全错误，不回传原始媒体信息。"""
    import av

    av.logging.set_level(av.logging.PANIC)
    with av.open(
        io.BytesIO(content), format=FORMATS[kind], options={"protocol_whitelist": "pipe"}
    ) as container:
        if len(container.streams) != 1 or container.streams[0].type != "audio":
            raise ValueError("audio-only")
        stream = container.streams.audio[0]
        stream.codec_context.thread_count = 1
        samples_seconds = 0.0
        first_time = None
        last_end = None
        duration = 0.0
        for packet in container.demux(stream):
            if packet.is_corrupt:
                raise ValueError("corrupt")
            for frame in packet.decode():
                if (
                    not 1 <= len(frame.layout.channels) <= 2
                    or not 8000 <= frame.sample_rate <= 96000
                ):
                    raise ValueError("unsupported audio")
                length = frame.samples / frame.sample_rate
                samples_seconds += length
                if frame.time is not None:
                    if not math.isfinite(frame.time):
                        raise ValueError("timestamp")
                    first_time = frame.time if first_time is None else min(first_time, frame.time)
                    last_end = (
                        frame.time + length
                        if last_end is None
                        else max(last_end, frame.time + length)
                    )
                duration = max(
                    samples_seconds, last_end - first_time if first_time is not None else 0
                )
                if duration > MAX_SECONDS:
                    raise ValueError("too long")
        if duration <= 0:
            raise ValueError("empty audio")
        return math.ceil(duration * 1000)


def main() -> None:
    try:
        content = sys.stdin.buffer.read(10485761)
        if not 0 < len(content) <= 10485760:
            raise ValueError("size")
        result = {"duration_ms": inspect(content, sys.argv[1])}
    except ImportError:
        result = {"error": "UNAVAILABLE"}
    except Exception:
        result = {"error": "INVALID_AUDIO"}
    print(json.dumps(result))


if __name__ == "__main__":
    main()

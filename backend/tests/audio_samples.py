"""生成可真实解码的静音样本，不替代手机录音验收。"""

from io import BytesIO

import av


def make_audio(seconds: float = 1, kind: str = "webm") -> bytes:
    output = BytesIO()
    with av.open(output, "w", format=kind) as container:
        stream = container.add_stream(
            {"webm": "libopus", "ogg": "libopus", "mp4": "aac"}[kind], rate=48000
        )
        stream.layout = "mono"
        remaining = round(seconds * 48000)
        position = 0
        while remaining:
            size = min(960, remaining)
            frame = av.AudioFrame(format="fltp", layout="mono", samples=size)
            frame.sample_rate = 48000
            frame.pts = position
            for plane in frame.planes:
                plane.update(bytes(plane.buffer_size))
            for packet in stream.encode(frame):
                container.mux(packet)
            position += size
            remaining -= size
        for packet in stream.encode(None):
            container.mux(packet)
    return output.getvalue()

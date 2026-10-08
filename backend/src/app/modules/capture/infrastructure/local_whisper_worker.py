"""隔离 CPU Whisper 推理的子进程入口；stdin 为音频字节，stdout 为安全 JSON。

子进程不访问数据库或对象存储，也不输出客户原文到日志。父进程可在超时后
直接结束推理；这比取消 asyncio 线程更接近 .NET CancellationToken 对外部进程的控制。
"""

import json
import sys
from io import BytesIO


def main() -> int:
    """加载已下载模型，解码音频并完整消费片段；失败只返回固定错误码。"""
    try:
        from faster_whisper import WhisperModel

        model_path, threads, language = sys.argv[1:4]
        model = WhisperModel(
            model_path, device="cpu", compute_type="int8", cpu_threads=int(threads)
        )
        segments, _ = model.transcribe(
            BytesIO(sys.stdin.buffer.read()),
            beam_size=5,
            language=None if language == "auto" else language,
        )
        value = "".join(segment.text for segment in segments).strip()
        # JSON 转义中文，避免 Windows 子进程 stdout 使用本机代码页而非 UTF-8。
        print(json.dumps({"text": value}))
        return 0
    except Exception:
        print('{"error":"UNAVAILABLE"}')
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

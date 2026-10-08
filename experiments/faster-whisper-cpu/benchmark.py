"""用真实录音测量 Whisper small 的 CPU INT8 转写耗时和文本。

输入为本机音频文件；输出为控制台上的耗时、语言和转写文本，不写数据库。
模型首次运行会下载到用户缓存；依赖、解码或模型失败时直接报错并返回非零状态。
"""

from __future__ import annotations

import argparse
from pathlib import Path
from time import perf_counter

from faster_whisper import WhisperModel


def main() -> None:
    """解析本机录音并完整消费转写片段，避免只计到惰性生成器创建时间。"""
    parser = argparse.ArgumentParser(
        description="Whisper small / CPU INT8 本地录音基准"
    )
    parser.add_argument("audio", type=Path, help="本机录音文件，支持 PyAV 可解码格式")
    parser.add_argument("--language", help="如 zh 或 en；默认由模型检测")
    parser.add_argument("--threads", type=int, default=4, help="CPU 线程数，默认 4")
    args = parser.parse_args()

    if not args.audio.is_file():
        parser.error(f"找不到录音文件：{args.audio}")
    if args.threads < 1:
        parser.error("--threads 必须大于零")

    load_start = perf_counter()
    model = WhisperModel(
        "small", device="cpu", compute_type="int8", cpu_threads=args.threads
    )
    load_seconds = perf_counter() - load_start

    transcribe_start = perf_counter()
    segments, info = model.transcribe(
        str(args.audio), beam_size=5, language=args.language
    )
    transcript = "".join(segment.text for segment in segments).strip()
    transcribe_seconds = perf_counter() - transcribe_start

    print(f"模型加载：{load_seconds:.2f} 秒")
    print(f"录音时长：{info.duration:.2f} 秒")
    print(f"转写耗时：{transcribe_seconds:.2f} 秒")
    if info.duration > 0:
        print(f"转写/录音时长：{transcribe_seconds / info.duration:.2f}")
    print(f"检测语言：{info.language}（置信度 {info.language_probability:.2f}）")
    print(f"转写文本：{transcript}")


if __name__ == "__main__":
    main()

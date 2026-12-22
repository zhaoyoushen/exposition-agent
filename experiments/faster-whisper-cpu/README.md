# 本地语音转写实验（Python 3.13）

这个目录保留独立基准脚本，用于验证 Windows + Python 3.13 + faster-whisper + Whisper small + CPU INT8。产品后端现已通过 `STT_PROVIDER=local_whisper` 接入同一模型；基准脚本本身仍不连接数据库。录音仅从本机读取；准备模型时需要联网下载，之后 API 只读使用本地模型文件。

在 PowerShell 中从仓库根目录执行：

```powershell
uv venv --python 3.13 experiments/faster-whisper-cpu/.venv
uv pip install --python experiments/faster-whisper-cpu/.venv/Scripts/python.exe -r experiments/faster-whisper-cpu/requirements.txt
& experiments/faster-whisper-cpu/.venv/Scripts/python.exe experiments/faster-whisper-cpu/prepare_model.py
& experiments/faster-whisper-cpu/.venv/Scripts/python.exe experiments/faster-whisper-cpu/benchmark.py "C:\录音\展会样本.webm" --threads 4
```

先安装项目已使用的 [uv](https://docs.astral.sh/uv/)；如果当前终端通过 `python -m uv` 调用 uv，可将上面两处 `uv` 换成 `python -m uv`。`.venv/` 已被仓库忽略；录音建议放在仓库外或被忽略的 `.tools/`，不要提交含客户信息的音频或转写输出。

优先测 1–3 分钟真实中英混合、专有名词和现场噪声录音。记录 CPU 型号、录音时长、加载与转写耗时、文本错误及人工修正量。`转写/录音时长` 小于 1 表示本次转写快于录音时长；还应对照现有 75 秒请求预算、120 秒租约判断是否需要调整。首次下载和冷启动单独看，不混入稳态转写性能。

2026-10-08 的技术冒烟测试使用 3 秒合成静音：默认自动语言检测时加载 4.85 秒、转写 69.42 秒；加 `--language zh` 时加载 4.85 秒、转写 3.79 秒。静音不能用来推断真实语音质量或平均速度；两种语言模式都需要用同一组真实录音比较，中英混合时还要检查强制中文是否漏识英文内容。

脚本完整遍历 faster-whisper 返回的片段生成器；否则只调用 `transcribe()` 会少算实际推理时间。这里类似 .NET 的延迟枚举：创建枚举器不代表工作已经执行。速度与质量取决于本机 CPU 和录音内容；在真实录音验证前不视为 M4 完成。

目前固定 PyAV 18.1.1（18.1.0 因 double-free 被上游撤回）：实测 19.0.1 与 faster-whisper 1.2.1 的 `metadata_errors` 解码参数不兼容。该固定与后端当前 PyAV 版本一致。

`prepare_model.py` 从 Hugging Face 的 `Systran/faster-whisper-small` 下载固定修订号 `536b0662742c02347bc0e980a01041f333bce120` 到 `.tools/models/faster-whisper-small`。这是产品 API 的只读模型目录，Git 不跟踪权重。详细集成流程和图见[本地 HTML 说明](../../docs/学习笔记/10_本地Whisper转写.html)。

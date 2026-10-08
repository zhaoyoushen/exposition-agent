"""从 Hugging Face 固定版本下载模型到供 API 只读挂载的本地目录。

输出为 .tools/models/faster-whisper-small；模型权重不进入 Git。下载失败时
不修改业务配置，已有录音仍可保留并在修复后重试。
"""

from pathlib import Path

from huggingface_hub import snapshot_download

REPOSITORY = "Systran/faster-whisper-small"
REVISION = "536b0662742c02347bc0e980a01041f333bce120"


def main() -> None:
    """固定 Hugging Face 修订号，避免不同机器无意使用不同权重。"""
    root = Path(__file__).resolve().parents[2]
    destination = root / ".tools" / "models" / "faster-whisper-small"
    snapshot_download(
        repo_id=REPOSITORY,
        revision=REVISION,
        cache_dir=root / ".tools" / "hf-cache",
        local_dir=destination,
        allow_patterns=["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"],
    )
    print(f"模型已准备：{destination}")


if __name__ == "__main__":
    main()

"""CI 检查：主干上已有的迁移文件不能被修改、删除或改名（架构师决定，ADR 0014“迁移冻结”）。

用法（需要完整历史，CI 中 checkout 用 fetch-depth: 0）::

    python scripts/check_migrations_immutable.py             # 默认与 origin/main 比较
    python scripts/check_migrations_immutable.py --base <ref>

执行 ``git diff --name-status <base>...HEAD -- backend/alembic/versions``（三点：与合并基点比较，
只看本分支的改动）。只允许 A（新增）；M/D/R/C/T 一律失败。唯一的例外是下面按文件名写死的
9 个旧迁移的删除（ADR 0014 第 11 节批准的团队化基线重置，PR #9）；没有任何通用开关、环境变量
或提交信息标记。PR #9 合并后，下一个 PR 删除这个例外。

退出码：0 通过；1 有不允许的改动；2 无法比较（例如缺少 base）。只读 Git，不改工作区。
"""

from __future__ import annotations

import argparse
import subprocess
import sys

VERSIONS = "backend/alembic/versions/"
# ADR 0014 第 11 节：团队化基线重置，旧迁移链 0001–0009 在没有真实数据时整体删除（PR #9）。
# 只豁免这 9 个文件的删除；PR #9 合并后下一个 PR 删除本豁免。
APPROVED_DELETIONS = frozenset(
    VERSIONS + name
    for name in (
        "0001_workspaces.py",
        "0002_leads.py",
        "0003_run_draft_cleanup.py",
        "0004_customer_history.py",
        "0005_exhibition_conversation.py",
        "0006_audio_assets.py",
        "0007_audio_lifecycle.py",
        "0008_audio_transcriptions.py",
        "0009_conversation_summaries.py",
    )
)


def git(*args: str) -> subprocess.CompletedProcess:
    return subprocess.run(["git", *args], capture_output=True, text=True, check=False)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main", help="比较基准，默认 origin/main")
    args = parser.parse_args()
    diff = git("diff", "--name-status", "--no-renames", f"{args.base}...HEAD", "--", VERSIONS)
    if diff.returncode != 0:
        print(f"Cannot compare with {args.base!r}: {diff.stderr.strip()}")
        return 2
    problems = []
    for line in diff.stdout.splitlines():
        status, path = line.split("\t", 1)
        if status == "A":
            continue
        if status == "D" and path in APPROVED_DELETIONS:
            continue
        problems.append(f"{status}\t{path}")
    if problems:
        print("迁移推送后不能修改，请新建修订号 (migrations on the base branch are frozen;")
        print("only added files are allowed):")
        print("\n".join("  " + item for item in problems))
        return 1
    print(f"Migration freeze check passed against {args.base}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

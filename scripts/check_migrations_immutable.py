"""CI 检查：迁移文件一经提交就冻结（架构师决定，ADR 0014“迁移冻结规则”）。

用法（需要完整历史，CI 中 checkout 用 fetch-depth: 0）::

    python scripts/check_migrations_immutable.py             # PR：默认与 origin/main 比较
    python scripts/check_migrations_immutable.py --base <ref> # push 到 main：--base <event.before>

唯一的规则（主干上已有的迁移和只在本分支上的迁移都适用）：

1. ``base = merge-base(<--base>, HEAD)``。
2. ``backend/alembic/versions/`` 下每个文件的“初始内容”：``base`` 里有它就取 ``base`` 的版本；
   否则按 ``git rev-list --reverse --topo-order base..HEAD``（从旧到新）逐个提交查找，取它
   第一次出现的那个提交里的版本。
3. HEAD 里必须仍有这个文件，且 git blob（以及文件模式）与初始内容相同；否则失败。
4. 每个提交的文件清单都用 ``git ls-tree`` 读取完整树，而不是 ``git diff``/``git log`` 的状态
   字母：合并提交里夹带的修改、删除后重建、改名都会被发现（diff 只看两端，会漏掉中间状态，
   而且对合并提交默认不给出差异）。

冻结粒度是“提交”：Git 历史无法知道哪些提交推送过，所以新迁移要在一个提交里写完再推送；
本地尚未推送的提交可以 amend/squash（改写后，历史里只剩最终版本）。剩下的两个缺口靠规则
约束（见 backend/alembic/README.md）：推送后不改写历史、与 main 同步用 merge 不用 rebase；
修改本脚本、其测试、versions.sha256 已有行或 CI migrations 任务的 PR 需架构师评审。

退出码：0 通过；1 有迁移被修改、删除或改名；2 无法比较（例如 base 不存在）。只读 Git，不改工作区。
"""

from __future__ import annotations

import argparse
import subprocess
import sys

VERSIONS = "backend/alembic/versions/"
FROZEN_MESSAGE = "迁移提交后不能修改，请恢复原内容并新建修订号"

# (mode, blob)：mode 也比较，单独改可执行位同样算修改。
Entry = tuple[str, str]


class GitError(RuntimeError):
    """git 命令失败（例如 base 不存在、历史不完整）。"""


def git(*args: str) -> str:
    """运行只读 git 命令并返回 stdout；失败时抛 GitError。"""
    result = subprocess.run(["git", *args], capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise GitError(f"git {' '.join(args)}: {result.stderr.strip()}")
    return result.stdout


def tree_entries(commit: str) -> dict[str, Entry]:
    """读取某个提交里 versions/ 下的完整文件清单：{路径: (mode, blob)}。

    ``--full-tree`` 让路径总是相对仓库根目录，与当前工作目录无关。
    """
    output = git("ls-tree", "-r", "--full-tree", commit, "--", VERSIONS)
    entries: dict[str, Entry] = {}
    for line in output.splitlines():
        meta, path = line.split("\t", 1)
        mode, _kind, blob = meta.split()
        entries[path] = (mode, blob)
    return entries


def initial_entries(base: str) -> dict[str, Entry]:
    """每个迁移文件的初始内容：base 中的版本，或 base..HEAD 中第一次出现时的版本。"""
    initial = tree_entries(base)
    commits = git("rev-list", "--reverse", "--topo-order", f"{base}..HEAD").split()
    for commit in commits:
        for path, entry in tree_entries(commit).items():
            initial.setdefault(path, entry)
    return initial


def find_problems(base_ref: str) -> tuple[str, list[str]]:
    """返回 (merge-base, 违规说明列表)。"""
    base = git("merge-base", base_ref, "HEAD").strip()
    head = tree_entries("HEAD")
    problems = []
    for path, entry in sorted(initial_entries(base).items()):
        current = head.get(path)
        if current is None:
            problems.append(f"{path}: 已删除或改名 (deleted or renamed)")
        elif current != entry:
            problems.append(f"{path}: 内容或模式与首次提交时不同 (changed since first committed)")
    return base, problems


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--base", default="origin/main", help="比较基准，默认 origin/main")
    args = parser.parse_args()
    try:
        base, problems = find_problems(args.base)
    except GitError as error:
        print(f"Cannot compare with {args.base!r}: {error}")
        return 2
    if problems:
        print(f"{FROZEN_MESSAGE} (migrations are frozen once committed; base {base[:12]}):")
        print("\n".join("  " + item for item in problems))
        return 1
    print(f"Migration freeze check passed against {args.base} (merge-base {base[:12]}).")
    return 0


if __name__ == "__main__":
    sys.exit(main())

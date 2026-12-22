"""迁移文件规则（架构师决定，ADR 0014“迁移冻结”）：不连数据库的单元测试。

1. 推送过的迁移按字节冻结：``backend/alembic/versions.sha256`` 每行是一个迁移文件的 SHA-256
   和文件名；``versions/`` 中每个文件都必须在列表里且哈希一致，列表里也不能有多余的行。
   新增迁移时在列表末尾追加一行；修改或删除已有行必须在 PR 说明里解释（需架构师事先同意）。
   哈希按 LF 换行计算（``.gitattributes`` 固定 LF；为容忍 Windows 上已有的 CRLF 检出，先把 CRLF
   归一为 LF），所以任何可见字符、注释或格式变化都会失败。
2. 迁移文件只能导入 alembic 和标准库：不导入应用代码，也不互相导入——应用代码以后会变，
   而迁移必须永远按当初的样子重放。
"""

import ast
import hashlib
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
VERSIONS = BACKEND / "alembic" / "versions"
CHECKSUMS = BACKEND / "alembic" / "versions.sha256"
FROZEN_MESSAGE = "迁移推送后不能修改，请新建修订号"


def file_hash(path: Path) -> str:
    return hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest()


def test_migration_files_match_the_frozen_checksums():
    listed = {}
    for line in CHECKSUMS.read_text(encoding="utf-8").splitlines():
        digest, name = line.split("  ", 1)
        assert name not in listed, f"{FROZEN_MESSAGE}: duplicate line for {name}"
        listed[name] = digest
    actual = {path.name: file_hash(path) for path in sorted(VERSIONS.glob("*.py"))}
    missing = sorted(set(actual) - set(listed))
    extra = sorted(set(listed) - set(actual))
    changed = sorted(name for name in set(actual) & set(listed) if actual[name] != listed[name])
    assert not missing, f"新迁移要在 versions.sha256 末尾追加一行: {missing}"
    assert not extra, f"{FROZEN_MESSAGE}: 列表中的迁移文件不存在 {extra}"
    assert not changed, f"{FROZEN_MESSAGE}: {changed}"


def test_migrations_import_only_alembic_and_the_standard_library():
    allowed = set(sys.stdlib_module_names) | {"alembic", "__future__"}
    for path in sorted(VERSIONS.glob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                roots = [alias.name.split(".")[0] for alias in node.names]
            elif isinstance(node, ast.ImportFrom):
                assert node.level == 0, f"{path.name}: relative import"
                roots = [(node.module or "").split(".")[0]]
            else:
                continue
            for root in roots:
                assert root in allowed, f"{path.name} imports {root!r}; only alembic/stdlib allowed"

"""提交回执（EA-22）的单元测试：种类枚举与数据库格式一致；五个写接口都必须带提交 ID。

不需要数据库。数据库行为（重放、并发、回滚后无回执等）在 tests/test_submission_receipts.py。
"""

import ast
import re
from pathlib import Path

from fastapi.testclient import TestClient
from submission_ids import id_field, with_ids

from app.main import create_app
from app.shared.domain.receipts import KIND_FORMAT, ReceiptKind
from app.shared.infrastructure.config import Settings

MIGRATION = Path(__file__).resolve().parents[1] / "alembic/versions/tb0006_receipt_kind_format.py"


def migration_constant(name: str):
    """读迁移文件里的常量（只解析，不导入：迁移冻结后按字节比较，不依赖运行环境）。"""
    for node in ast.parse(MIGRATION.read_text(encoding="utf-8")).body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", None) == name:
            return ast.literal_eval(node.value)
    raise AssertionError(f"{name} not found in {MIGRATION.name}")


def test_receipt_kinds_are_the_agreed_set():
    """允许的种类只在枚举里维护；值写进数据库后不能改名（旧回执按旧值比较）。"""
    assert {kind.value for kind in ReceiptKind} == {
        "message",
        "lead",
        "exhibition",
        "exhibition_update",
        "draft_edit",
        "draft_confirm",
        "process",
        "lead_split",
        "review_submit",
        "team_update",
    }


def test_every_kind_satisfies_the_database_format():
    """tb0006 的 CHECK 是 ``kind ~ '^[a-z_]{1,32}$'``；代码里的格式与它一致，每个值都满足。"""
    assert f"^{KIND_FORMAT.pattern}$" == migration_constant("KIND_FORMAT")
    database = re.compile(migration_constant("KIND_FORMAT"))
    for kind in ReceiptKind:
        assert KIND_FORMAT.fullmatch(kind.value), kind
        assert database.match(kind.value), kind
    for bad in ("", "Draft", "draft-edit", "a" * 33, "draft edit"):
        assert not database.match(bad), bad


def test_migration_keeps_the_old_kinds_for_downgrade():
    """降级恢复 tb0002 的约束：同名、同样只允许两种旧值。"""
    assert migration_constant("CONSTRAINT") == "sync_receipts_kind_check"
    assert migration_constant("OLD_KINDS") == ("message", "lead")


def test_test_helper_adds_ids_only_to_the_five_endpoints():
    assert id_field("POST", "/exhibitions") == "id"
    assert id_field("PATCH", "/api/v1/exhibitions/x") == "request_id"
    assert id_field("PATCH", "/lead-drafts/x") == "request_id"
    assert id_field("POST", "/lead-drafts/x/confirm") == "request_id"
    assert id_field("POST", "/leads/x/process") == "attempt_id"
    assert id_field("POST", "/split-prompts/x/split") == "request_id"
    assert id_field("POST", "/split-prompts/x/decision") is None  # 天然幂等，不需要回执
    assert id_field("POST", "/messages/x/process") is None  # EA-05/06 删除的旧接口
    assert id_field("POST", "/exhibitions/x/leads") is None
    assert id_field("GET", "/exhibitions") is None
    kept = with_ids("POST", "/exhibitions", {"name": "x", "id": "fixed"})
    assert kept == {"name": "x", "id": "fixed"}
    added = with_ids("PATCH", "/lead-drafts/x", {"revision": 1})
    assert set(added) == {"revision", "request_id"}


def test_all_five_submission_endpoints_require_their_id():
    """OpenAPI 契约：ID 字段是必填的（缺少时 422，不会悄悄按“新操作”处理）。"""
    with TestClient(create_app(Settings(app_env="test"))) as client:
        schemas = client.get("/openapi.json").json()["components"]["schemas"]
    required = {
        "CreateExhibition": "id",
        "UpdateExhibition": "request_id",
        "EditDraft": "request_id",
        "ConfirmDraft": "request_id",
        "ProcessMessage": "attempt_id",
        "SplitRecords": "request_id",
    }
    for schema, field in required.items():
        assert field in schemas[schema]["required"], schema
        assert schemas[schema]["properties"][field]["format"] == "uuid", schema

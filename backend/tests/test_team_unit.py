"""团队权限的纯单元测试（ADR 0014 第 12 节末尾）：不连数据库。

覆盖 require_creator_or_admin / require_admin 的真值表、load_actor 三种结果到 HTTP 错误的映射、
采集时间边界值（正好 7 天、正好 5 分钟）、数据库错误码映射。
"""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.modules.identity.domain.actor import (
    Actor,
    actor_status_error,
    require_admin,
    require_creator_or_admin,
    require_epoch,
)
from app.modules.leads.domain.capture_time import resolve_captured_at
from app.presentation.errors import register_error_handlers
from app.shared.domain.errors import Conflict, Forbidden, NotFound
from app.shared.infrastructure.db_errors import translate_db_error

ME, OTHER = uuid4(), uuid4()


def actor(role: str) -> Actor:
    return Actor(ME, uuid4(), role, uuid4(), "me")


@pytest.mark.parametrize(
    "role,owner,allowed",
    [
        ("member", ME, True),
        ("member", OTHER, False),
        ("member", None, False),
        ("admin", ME, True),
        ("admin", OTHER, True),
        ("admin", None, True),
    ],
)
def test_require_creator_or_admin_truth_table(role, owner, allowed):
    if allowed:
        require_creator_or_admin(actor(role), owner)
    else:
        with pytest.raises(Forbidden) as error:
            require_creator_or_admin(actor(role), owner)
        assert error.value.code == "FORBIDDEN_NOT_CREATOR"


@pytest.mark.parametrize("role,allowed", [("admin", True), ("member", False)])
def test_require_admin_truth_table(role, allowed):
    if allowed:
        require_admin(actor(role))
    else:
        with pytest.raises(Forbidden) as error:
            require_admin(actor(role))
        assert error.value.code == "FORBIDDEN_NOT_ADMIN"


def test_epoch_mismatch_is_conflict_and_none_is_internal():
    me = actor("member")
    require_epoch(me, me.membership_epoch)
    require_epoch(me, None)
    with pytest.raises(Conflict) as error:
        require_epoch(me, uuid4())
    assert error.value.code == "MEMBERSHIP_EPOCH_MISMATCH"


@pytest.mark.parametrize(
    "status,code", [("removed", "TEAM_MEMBERSHIP_REVOKED"), ("none", "TEAM_REQUIRED")]
)
def test_load_actor_status_maps_to_403(status, code):
    app = FastAPI()
    register_error_handlers(app)

    @app.get("/probe")
    async def probe():
        raise actor_status_error(status)

    @app.middleware("http")
    async def request_id(request, call_next):
        request.state.request_id = "test"
        return await call_next(request)

    response = TestClient(app).get("/probe")
    assert response.status_code == 403
    assert response.json()["error"]["code"] == code


RECEIVED = datetime(2026, 12, 21, 12, tzinfo=UTC)


@pytest.mark.parametrize(
    "client,expected,corrected",
    [
        (None, RECEIVED, False),
        # EA-02b：下限从 7 天改为 90 天（PO 规则），两端都包含。
        (RECEIVED - timedelta(days=90), RECEIVED - timedelta(days=90), False),
        (RECEIVED - timedelta(days=90, microseconds=1), RECEIVED, True),
        (RECEIVED - timedelta(days=8), RECEIVED - timedelta(days=8), False),
        (RECEIVED + timedelta(minutes=5), RECEIVED + timedelta(minutes=5), False),
        (RECEIVED + timedelta(minutes=5, microseconds=1), RECEIVED, True),
        (RECEIVED - timedelta(hours=3), RECEIVED - timedelta(hours=3), False),
    ],
)
def test_captured_at_boundaries(client, expected, corrected):
    assert resolve_captured_at(client, RECEIVED) == (expected, corrected)


def test_captured_at_requires_timezone():
    with pytest.raises(ValueError):
        resolve_captured_at(datetime(2026, 12, 21), RECEIVED)


class FakeOrig(Exception):
    def __init__(self, sqlstate, message):
        super().__init__(message)
        self.sqlstate = sqlstate


def test_team_switch_messages_start_with_the_team_name():
    """PO 审定（PR #16）：两种切换被拒的文案都以“还不能加入 X。”开头。"""
    from app.shared.domain.errors import team_switch_message

    assert team_switch_message("HAS_CUSTOMER_DATA", "Nordwind 外贸") == (
        "还不能加入“Nordwind 外贸”。你现在的团队里还有客户资料或记录。一个账号只能在一个团队里。"
        "要加入新团队：先在原团队导出 Excel 留底，"
        "再删除这些客户和记录。只导出不会让你通过。"
    )
    assert team_switch_message("HAS_OTHER_MEMBERS", "Nordwind 外贸") == (
        "还不能加入“Nordwind 外贸”。你所在的团队还有其他成员，需要原团队管理员先把你移除。"
    )
    assert team_switch_message("HAS_OTHER_MEMBERS", None).startswith("还不能加入这个团队。")


@pytest.mark.parametrize(
    "state,message,kind,code",
    [
        ("EA401", "FORBIDDEN_NOT_ADMIN", Forbidden, "FORBIDDEN_NOT_ADMIN"),
        ("EA402", "FORBIDDEN_NOT_CREATOR", Forbidden, "FORBIDDEN_NOT_CREATOR"),
        ("EA404", "INVITE_INVALID", NotFound, "INVITE_INVALID"),
        ("EA404", "MEMBER_NOT_FOUND", NotFound, "NOT_FOUND"),
        ("EA409", "TEAM_SWITCH_BLOCKED:HAS_CUSTOMER_DATA", Conflict, "HAS_CUSTOMER_DATA"),
        ("EA409", "TEAM_SWITCH_BLOCKED:HAS_OTHER_MEMBERS", Conflict, "HAS_OTHER_MEMBERS"),
        ("EA409", "LAST_ADMIN", Conflict, "LAST_ADMIN"),
        ("42501", "new row violates row-level security policy", Forbidden, "FORBIDDEN"),
        ("23505", "duplicate key", Conflict, "CONFLICT"),
    ],
)
def test_db_errors_map_to_domain(state, message, kind, code):
    translated = translate_db_error(FakeOrig(state, message))
    assert isinstance(translated, kind)
    if code:
        assert translated.code == code
    assert translate_db_error(FakeOrig("22001", "too long")) is None


def test_expected_schema_revision_is_the_alembic_head():
    """新增迁移时必须同步 EXPECTED_SCHEMA_REVISION，否则启动自检和 /ready 会拒绝新库。"""
    from pathlib import Path

    from alembic.config import Config
    from alembic.script import ScriptDirectory

    from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION

    config = Config(str(Path(__file__).resolve().parents[1] / "alembic.ini"))
    assert ScriptDirectory.from_config(config).get_heads() == [EXPECTED_SCHEMA_REVISION]


@pytest.mark.parametrize(
    "revisions,fragment",
    [
        (None, "不存在或不可读"),
        ([], "为空"),
        (["tb0004", "tb0003"], "有 2 行"),
        (["t0003"], "修订号为 t0003"),
    ],
)
def test_stale_schema_reasons_are_specific(revisions, fragment):
    """连接检查、启动自检和 /ready 共用同一个判断；多行和空表都算不正确，原因写清楚。"""
    from app.shared.infrastructure.role_check import (
        EXPECTED_SCHEMA_REVISION,
        StaleSchema,
        _raise_if_stale,
    )

    _raise_if_stale([EXPECTED_SCHEMA_REVISION])
    with pytest.raises(StaleSchema) as error:
        _raise_if_stale(revisions)
    assert fragment in error.value.reason_zh


def test_stale_schema_response_states_the_actual_revision():
    """第 67 项 D1：旧库上业务接口的 503 提示写明数据库实际的修订号和程序需要的修订号
    （不只是“未就绪”），部署的人不用猜是没迁移还是迁移到了别的版本。不需要数据库。"""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.presentation.errors import register_error_handlers
    from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION, _raise_if_stale

    app = FastAPI()
    register_error_handlers(app)

    @app.middleware("http")
    async def with_request_id(request, call_next):  # 错误信封里要带 request_id
        request.state.request_id = "test"
        return await call_next(request)

    @app.get("/probe")
    async def probe() -> None:
        _raise_if_stale(["tb0003"])

    response = TestClient(app).get("/probe")
    assert response.status_code == 503
    message = response.json()["error"]["message"]
    assert "数据库修订号为 tb0003" in message
    assert f"程序需要 {EXPECTED_SCHEMA_REVISION}" in message


def test_delete_preview_caps_names_at_five_and_orders_by_count():
    """EA-20 C17：删除客户前的录入人最多 5 个，按条数从多到少；人数单独给出。"""
    import asyncio
    from contextlib import asynccontextmanager
    from uuid import uuid4

    from app.modules.identity.domain.actor import Actor
    from app.modules.leads.application.service import LeadService

    me = uuid4()
    others = [uuid4() for _ in range(7)]
    actor = Actor(
        user_id=me, team_id=uuid4(), role="admin", membership_epoch=uuid4(), display_name="我"
    )

    class Repo:
        def __init__(self):
            self.actor = actor

        async def lead(self, lead_id, lock=False):
            return {"id": lead_id, "created_by": me}

        async def record_counts_by_author(self, lead_id):
            return {me: 2, **{user: i + 1 for i, user in enumerate(others)}}

        async def member_names(self):
            return {user: f"成员{i + 1}" for i, user in enumerate(others)}

    service = LeadService.__new__(LeadService)

    @asynccontextmanager
    async def unit():
        yield Repo()

    service.unit = unit
    summary = asyncio.run(service.delete_preview(uuid4()))
    assert summary["record_count"] == 2 + sum(range(1, 8))
    assert summary["others_record_count"] == sum(range(1, 8))
    assert summary["other_recorder_count"] == 7
    assert summary["other_recorders"] == ["成员7", "成员6", "成员5", "成员4", "成员3"]

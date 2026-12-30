"""EA-02b 后续（tb0013）：删除路径上三个外键引用方的索引。真实 PostgreSQL，不调用模型。

- 升级到 head 之后三个索引都在，列和部分索引的条件与 PR #40 测量时的候选相同；
- 外键动作那种查找（``team_id = $1 AND 列 = $2``，参数化的通用计划）能用上这样定义的索引，
  包括带 ``IS NOT NULL`` 条件的两个部分索引；
- tb0013 自己的降级删掉三个索引，再升级又建回来。

.NET 类比：相当于对 EF Core 迁移跑一次 ``Up``/``Down`` 再查 ``sys.indexes``。差别是这里直接
调用迁移文件里的函数（Alembic 的迁移就是普通 Python 模块），升级则走生产用的命令行。
"""

from __future__ import annotations

import os

import pytest
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from local_stack import connect_local
from sqlalchemy import create_engine
from team_support import admin_url, as_admin
from test_team_structure import alembic_upgrade, load_migration, stamp
from test_workspace_integration import local_users  # noqa: F401

from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION

pytestmark = pytest.mark.skipif(os.getenv("TEST_LOCAL_SUPABASE") != "1", reason="Local opt-in")

TB0013 = load_migration("tb0013_delete_path_indexes")

# 索引名 → pg_indexes.indexdef（PostgreSQL 规范化后的写法）。
EXPECTED_INDEXES = {
    "messages_by_routed_message": (
        "CREATE INDEX messages_by_routed_message ON app.messages "
        "USING btree (team_id, routed_message_id) WHERE (routed_message_id IS NOT NULL)"
    ),
    "drafts_by_trigger_message": (
        "CREATE INDEX drafts_by_trigger_message ON app.lead_drafts "
        "USING btree (team_id, trigger_message_id) WHERE (trigger_message_id IS NOT NULL)"
    ),
    "drafts_by_lead": (
        "CREATE INDEX drafts_by_lead ON app.lead_drafts USING btree (team_id, lead_id)"
    ),
}
# 索引名 → (表, 外键动作按它查找的列)。
LOOKUPS = {
    "messages_by_routed_message": ("messages", "routed_message_id"),
    "drafts_by_trigger_message": ("lead_drafts", "trigger_message_id"),
    "drafts_by_lead": ("lead_drafts", "lead_id"),
}


def delete_path_indexes(settings) -> dict[str, str]:
    """读出三个索引现在的定义；只返回可用的（``indisvalid``）索引。"""
    with as_admin(settings) as conn:
        rows = conn.execute(
            """SELECT i.indexname, i.indexdef
               FROM pg_indexes i
               JOIN pg_class c ON c.relname = i.indexname
               JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = i.schemaname
               JOIN pg_index x ON x.indexrelid = c.oid
               WHERE i.schemaname = 'app' AND i.indexname = ANY(%s) AND x.indisvalid""",
            [list(EXPECTED_INDEXES)],
        ).fetchall()
    return {row["indexname"]: row["indexdef"] for row in rows}


def test_delete_path_indexes_exist_and_serve_fk_lookups(local_users):  # noqa: F811
    """head 上三个索引的定义正确，外键动作那种参数化查找能用上这样定义的索引。

    第二步要回答的是“这个定义能不能用于这种查找”（部分索引要靠 ``列 = $2`` 推出
    ``列 IS NOT NULL``），不是“小表上规划器会不会选它”：测试库里表很小，真表上几个索引的
    估算成本几乎一样，选哪个不稳定。所以给每个索引建一张同结构的临时空表，只按库里读出的
    定义建这一个索引，关掉顺序扫描再看计划。``force_generic_plan`` 让计划不依赖具体参数值，
    和外键触发器缓存的计划一样。临时表随事务结束删除。
    """
    settings, _ = local_users
    actual = delete_path_indexes(settings)
    assert actual == EXPECTED_INDEXES
    with as_admin(settings) as conn:
        conn.execute("SET LOCAL enable_seqscan = off")
        conn.execute("SET LOCAL plan_cache_mode = force_generic_plan")
        for index, (table, column) in LOOKUPS.items():
            probe = f"probe_{index}"
            conn.execute(f"CREATE TEMP TABLE {probe} (LIKE app.{table}) ON COMMIT DROP")
            assert f" ON app.{table} " in actual[index]
            conn.execute(actual[index].replace(f" ON app.{table} ", f" ON {probe} "))
            conn.execute(
                f"PREPARE lookup_{index}(uuid, uuid) AS "
                f"SELECT 1 FROM {probe} WHERE team_id = $1 AND {column} = $2"
            )
            plan = conn.execute(
                f"EXPLAIN EXECUTE lookup_{index}("
                "'00000000-0000-0000-0000-000000000001', '00000000-0000-0000-0000-000000000002')"
            ).fetchall()
            conn.execute(f"DEALLOCATE lookup_{index}")
            text = "\n".join(row["QUERY PLAN"] for row in plan)
            assert f"using {index} on {probe}" in text, text
            assert f"{column} = $2" in text.split("Index Cond:", 1)[1].splitlines()[0], text


def test_tb0013_downgrade_drops_and_upgrade_restores(local_users):  # noqa: F811
    """tb0013 的降级只删三个索引；停在 tb0012 的库升级到 head 又建回来。"""
    settings, _ = local_users
    # 迁移角色的引擎只经 connect_local 拿连接（EA-SEC-05，同 test_ea07_pending.py）。
    engine = create_engine(
        "postgresql+psycopg://", creator=lambda: connect_local(admin_url(settings))
    )
    try:
        with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
            TB0013.downgrade()
        stamp(settings, "tb0012")
        assert delete_path_indexes(settings) == {}
        result = alembic_upgrade()
        assert result.returncode == 0, result.stdout + result.stderr
    finally:
        engine.dispose()
        # 中途失败时把版本号放回 head，不让后面的测试全部报“库不是最新”；
        # 那种情况下索引可能缺着，本测试已经失败。
        stamp(settings, EXPECTED_SCHEMA_REVISION)
    assert delete_path_indexes(settings) == EXPECTED_INDEXES
    with as_admin(settings) as conn:
        revision = conn.execute("SELECT version_num FROM public.alembic_version").fetchone()
    assert revision["version_num"] == "tb0013" == EXPECTED_SCHEMA_REVISION

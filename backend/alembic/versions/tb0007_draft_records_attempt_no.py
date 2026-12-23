"""EA-05 + EA-06 增量迁移：草稿包含的记录、运行的尝试次数（ADR 0017；ADR 0014 增补 A.4 修订）。

新增两列，都只随 INSERT 写入，不进任何 UPDATE 授权（应用角色改它们直接报权限错误）：

- ``lead_drafts.included_message_ids uuid[] NOT NULL DEFAULT '{}'``：这份草稿包含了哪些记录的
  信息。客户的基线草稿（待确认的，没有就是已确认的）的集合决定哪些记录“已整理”。
  按记录 ID 而不是序号：删除记录会留空号，新记录可能复用序号。
- ``processing_runs.attempt_no smallint NOT NULL DEFAULT 1 CHECK (attempt_no >= 1)``：
  同一批记录的第几次尝试（最多 3 次，应用代码限定）。

不新增表、索引、策略或函数，也不改授权（新列不在列级 UPDATE 授权里，表级 INSERT 已覆盖它们）。

回填：
- ``attempt_no``：已有运行都是 1（ADD COLUMN 的 DEFAULT 直接填好，不经过行级安全）。
- ``included_message_ids``：只回填待确认和已确认的草稿；被替代的草稿保持空集合。
  回填值 = 草稿创建时已经整理过的本客户记录：有一次成功的运行，且这次运行就是建这份草稿的
  （``draft_id``），或在草稿创建之前已经结束。旧流程里上一条记录整理成功之后才能追加下一条，
  所以这正是“草稿创建时会话里已有的记录”，只是排除了当时最后一条还没整理成功的记录
  （手工草稿创建时可能有这样一条）。

为什么回填要临时关掉 FORCE 和草稿触发器：业务表是 FORCE ROW LEVEL SECURITY，表 owner
（迁移角色）也受策略约束，而策略只授予 app_runtime。迁移角色不绕过 RLS 时：对 ``lead_drafts``
的 UPDATE 会静默地一行都不改，回填子查询读 ``messages``、``processing_runs`` 也一行都读不到
（每份草稿都得到空集合，什么都不报错）。所以三张表（``lead_drafts``、``messages``、
``processing_runs``）都在同一事务里临时 NO FORCE（owner 因此不受策略约束），回填，
**在恢复 FORCE 之前**检查“建过草稿的成功运行，其草稿的集合不能为空”（否则迁移失败而不是
静默留空），最后三张表一起恢复 FORCE。草稿触发器 ``lead_drafts_guard`` 拒绝修改已确认的草稿，
同样在这段里关掉再打开。迁移失败时整个事务回滚，FORCE 和触发器回到原样。

测试覆盖的边界：本地和 CI 的迁移角色是 Supabase 的 ``postgres``，它绕过 RLS
（``rolbypassrls``），所以回填测试走的是“绕过 RLS”的路径。不绕过 RLS 的角色那条路径
按上面的构造是正确的（NO FORCE 后 owner 不受策略约束），但没有测试覆盖。

可重复执行：``ADD COLUMN IF NOT EXISTS``；回填只改集合为空的行。
降级：删除两列（数据只是推导出来的，降级后应用退回 tb0006 的代码）。

迁移只导入 ``alembic.op``，不读取本文件以外的任何内容。推送后按字节冻结
（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0007"
down_revision = "tb0006"
branch_labels = None
depends_on = None

#: 回填要写或读的三张业务表（都是 FORCE RLS，见文件开头）。
BACKFILL_TABLES = ("lead_drafts", "messages", "processing_runs")

BACKFILL = """
    UPDATE app.lead_drafts d SET included_message_ids = COALESCE((
        SELECT array_agg(DISTINCT m.id) FROM app.messages m
        JOIN app.processing_runs r ON r.team_id = m.team_id AND r.message_id = m.id
        WHERE m.team_id = d.team_id AND m.conversation_id = d.conversation_id
        AND r.status = 'succeeded'
        AND (r.draft_id = d.id OR r.finished_at <= d.created_at)
    ), '{}')
    WHERE d.status IN ('pending', 'confirmed') AND d.included_message_ids = '{}'
"""

CHECK_BACKFILL = """
    DO $$ BEGIN
        IF EXISTS (
            SELECT 1 FROM app.lead_drafts d
            JOIN app.processing_runs r ON r.team_id = d.team_id AND r.draft_id = d.id
            WHERE d.status IN ('pending', 'confirmed') AND r.status = 'succeeded'
            AND d.included_message_ids = '{}'
        ) THEN
            RAISE EXCEPTION 'tb0007 backfill left drafts without records; refusing to continue';
        END IF;
    END $$
"""


def upgrade() -> None:
    op.execute(
        "ALTER TABLE app.processing_runs ADD COLUMN IF NOT EXISTS attempt_no smallint "
        "NOT NULL DEFAULT 1 CONSTRAINT processing_runs_attempt_no_check CHECK (attempt_no >= 1)"
    )
    op.execute(
        "ALTER TABLE app.lead_drafts ADD COLUMN IF NOT EXISTS included_message_ids uuid[] "
        "NOT NULL DEFAULT '{}'"
    )
    for table in BACKFILL_TABLES:
        op.execute(f"ALTER TABLE app.{table} NO FORCE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE app.lead_drafts DISABLE TRIGGER lead_drafts_guard")
    op.execute(BACKFILL)
    op.execute(CHECK_BACKFILL)
    op.execute("ALTER TABLE app.lead_drafts ENABLE TRIGGER lead_drafts_guard")
    for table in BACKFILL_TABLES:
        op.execute(f"ALTER TABLE app.{table} FORCE ROW LEVEL SECURITY")


def downgrade() -> None:
    op.execute("ALTER TABLE app.lead_drafts DROP COLUMN IF EXISTS included_message_ids")
    op.execute("ALTER TABLE app.processing_runs DROP COLUMN IF EXISTS attempt_no")

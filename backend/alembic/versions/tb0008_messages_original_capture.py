"""EA-07 增量迁移：可改的转写文字、首次提交的原文、采集方式和同组（ADR 0014 增补 A.2、A.4、A.6）。

``app.messages`` 新增三列，都只随 INSERT 写入，不进任何 UPDATE 授权：

- ``original_content text NOT NULL``：首次提交的文字（机器转写或用户打的字），之后永不改。
  长度约束和 ``content`` 相同。界面上“看修改前的文字”读它（EA-07 验收第 6 条）。
- ``capture_kind text NOT NULL CHECK (IN ('voice','text','card'))``：采集方式。
- ``capture_group_id uuid NULL``：录音和一起拍的名片同组（EA-09 才会用到，M1 一直为 NULL）。

授权和策略（增补 A.2）：

- ``content`` 加进 ``messages`` 的列级 UPDATE 授权：持有人可以改自己随手记里还没分配给客户的
  记录的文字。
- UPDATE 策略的持有人分支由 ``notes_holder_id = ME`` 改为
  ``notes_holder_id = ME AND resolution IS DISTINCT FROM 'customer'``。USING 检查的是修改
  **前**的行，所以“分配”这一步（把 resolution 从 needs_selection / note 改成 customer）仍然通过；
  分配之后这一行对持有人冻结。管理员分支和 WITH CHECK 不变。

索引（增补 A.6）：``(team_id, notes_holder_id) WHERE conversation_kind='notes' AND
resolution='needs_selection'``，“我的待处理”的未分配记录走它。

回填（架构师要求按 tb0007 的办法）：已有记录 ``original_content = content``、``capture_kind = 'text'``。
``messages`` 是 FORCE ROW LEVEL SECURITY，表 owner（迁移角色）也受策略约束，而策略只授予
app_runtime：不绕过 RLS 的迁移角色做这次 UPDATE 会一行都不改、也不报错。所以在同一事务里临时
NO FORCE，回填，**在恢复 FORCE 之前**检查两列没有 NULL（否则迁移失败而不是静默留空），再恢复
FORCE，最后才 SET NOT NULL。回填只读写 ``messages`` 一张表。``messages`` 上没有应用定义的触发器
（tb0003 的触发器只在 ``lead_drafts`` 和 ``leads`` 上），外键触发器不受这次 UPDATE 影响
（不改键列），所以不需要关触发器。迁移失败时整个事务回滚，FORCE 回到原样。

测试覆盖的边界同 tb0007：本地和 CI 的迁移角色（Supabase ``postgres``）绕过 RLS，回填测试走
“绕过 RLS”的路径；不绕过 RLS 的路径按构造正确，但没有测试覆盖。

可重复执行：``ADD COLUMN IF NOT EXISTS``、``CREATE INDEX IF NOT EXISTS``，回填只改 NULL 的行，
策略先 DROP 再 CREATE。
降级：恢复 tb0003 的 UPDATE 策略、撤销 ``content`` 的 UPDATE 授权、删除索引和三列
（降级后应用退回 tb0007 的代码）。

迁移只导入 ``alembic.op``，不读取本文件以外的任何内容。推送后按字节冻结
（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0008"
down_revision = "tb0007"
branch_labels = None
depends_on = None

T = "team_id = (SELECT app.current_team_id())"
ME = "(SELECT app.current_user_id())"
ADMIN = "(SELECT app.current_is_admin())"
REMOVED_HOLDER = "app.is_removed_member(notes_holder_id)"

#: tb0003 的 messages UPDATE 策略（降级时恢复）。
OLD_UPDATE_USING = (
    f"{T} AND conversation_kind = 'notes' AND (notes_holder_id = {ME} "
    f"OR ({ADMIN} AND resolution IS DISTINCT FROM 'customer' AND {REMOVED_HOLDER}))"
)
#: 本迁移之后的 USING：持有人分支多一个“还没分配给客户”的条件。
NEW_UPDATE_USING = (
    f"{T} AND conversation_kind = 'notes' AND ((notes_holder_id = {ME} "
    "AND resolution IS DISTINCT FROM 'customer') "
    f"OR ({ADMIN} AND resolution IS DISTINCT FROM 'customer' AND {REMOVED_HOLDER}))"
)
UPDATE_CHECK = f"{T} AND conversation_kind = 'notes' AND notes_holder_id = {ME}"

CHECK_BACKFILL = """
    DO $$ BEGIN
        IF EXISTS (
            SELECT 1 FROM app.messages
            WHERE original_content IS NULL OR capture_kind IS NULL
        ) THEN
            RAISE EXCEPTION 'tb0008 backfill left messages without content columns';
        END IF;
    END $$
"""


def _update_policy(using: str) -> None:
    op.execute("DROP POLICY IF EXISTS messages_update ON app.messages")
    op.execute(
        "CREATE POLICY messages_update ON app.messages FOR UPDATE TO app_runtime "
        f"USING ({using}) WITH CHECK ({UPDATE_CHECK})"
    )


def upgrade() -> None:
    op.execute("ALTER TABLE app.messages ADD COLUMN IF NOT EXISTS original_content text")
    op.execute("ALTER TABLE app.messages ADD COLUMN IF NOT EXISTS capture_kind text")
    op.execute("ALTER TABLE app.messages ADD COLUMN IF NOT EXISTS capture_group_id uuid")

    op.execute("ALTER TABLE app.messages NO FORCE ROW LEVEL SECURITY")
    op.execute(
        "UPDATE app.messages SET original_content = content WHERE original_content IS NULL"
    )
    op.execute("UPDATE app.messages SET capture_kind = 'text' WHERE capture_kind IS NULL")
    op.execute(CHECK_BACKFILL)
    op.execute("ALTER TABLE app.messages FORCE ROW LEVEL SECURITY")

    op.execute("ALTER TABLE app.messages ALTER COLUMN original_content SET NOT NULL")
    op.execute("ALTER TABLE app.messages ALTER COLUMN capture_kind SET NOT NULL")
    op.execute("""
        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint
                           WHERE conname = 'messages_original_content_check') THEN
                ALTER TABLE app.messages ADD CONSTRAINT messages_original_content_check
                    CHECK (length(trim(original_content)) BETWEEN 1 AND 12000);
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint
                           WHERE conname = 'messages_capture_kind_check') THEN
                ALTER TABLE app.messages ADD CONSTRAINT messages_capture_kind_check
                    CHECK (capture_kind IN ('voice', 'text', 'card'));
            END IF;
        END $$
    """)

    op.execute("GRANT UPDATE (content) ON app.messages TO app_runtime")
    _update_policy(NEW_UPDATE_USING)
    op.execute(
        "CREATE INDEX IF NOT EXISTS messages_pending_holder ON app.messages "
        "(team_id, notes_holder_id) "
        "WHERE conversation_kind = 'notes' AND resolution = 'needs_selection'"
    )


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS app.messages_pending_holder")
    _update_policy(OLD_UPDATE_USING)
    op.execute("REVOKE UPDATE (content) ON app.messages FROM app_runtime")
    op.execute("ALTER TABLE app.messages DROP COLUMN IF EXISTS capture_group_id")
    op.execute("ALTER TABLE app.messages DROP COLUMN IF EXISTS capture_kind")
    op.execute("ALTER TABLE app.messages DROP COLUMN IF EXISTS original_content")

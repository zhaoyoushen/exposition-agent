"""EA-02b 后续：删除路径上三个外键引用方的索引（ADR 0014“延后”一行，PR #40 的测量）。

PostgreSQL 不给外键的引用方自动建索引。删除被引用的行时，外键动作要在引用表里找引用它的行，
没有索引就扫全表，而且不受 RLS 过滤（扫的是所有团队的行）。PR #40 在大数据量（两个团队共
3 万客户）下量出删除一个客户 61.1 ms，其中这三个外键的触发器分别占 20.9、16.1、5.7 ms，
按测量前定下的规则（占删除语句耗时 ≥ 20%，或删除一个客户时 ≥ 5 ms）都要加：

- ``messages_by_routed_message``：``messages(team_id, routed_message_id)``，只含已分配的随手记
  （``routed_message_id IS NOT NULL``）。服务删记录时 ``ON DELETE SET NULL`` 的查找。
- ``drafts_by_trigger_message``：``lead_drafts(team_id, trigger_message_id)``，只含有触发记录的
  草稿。服务删记录时 ``ON DELETE SET NULL`` 的查找。
- ``drafts_by_lead``：``lead_drafts(team_id, lead_id)``。服务删客户时的 ``ON DELETE CASCADE``，
  也是 ``(team_id, lead_id, conversation_id)`` 那个外键的前缀。

列和部分索引的条件与测量时用的候选相同。外键动作的查找是 ``列 = $n``，等号不接受 NULL，
所以规划器能用带 ``IS NOT NULL`` 条件的部分索引。只加索引：不改表、策略、授权和数据。

不用 ``CONCURRENTLY``（迁移在事务里执行，它不能在事务里用）；建索引期间这两张表不能写入，
目前的数据量下是瞬间的事。同名索引已经存在时直接失败（不写 ``IF NOT EXISTS``）：否则定义
不同的同名索引会被当成已经建好。降级删掉三个索引。
迁移只导入 ``alembic.op``，不读取本文件以外的任何内容。推送后按字节冻结
（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0013"
down_revision = "tb0012"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "CREATE INDEX messages_by_routed_message ON app.messages(team_id, routed_message_id) "
        "WHERE routed_message_id IS NOT NULL"
    )
    op.execute(
        "CREATE INDEX drafts_by_trigger_message ON app.lead_drafts(team_id, trigger_message_id) "
        "WHERE trigger_message_id IS NOT NULL"
    )
    op.execute("CREATE INDEX drafts_by_lead ON app.lead_drafts(team_id, lead_id)")


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS app.drafts_by_lead")
    op.execute("DROP INDEX IF EXISTS app.drafts_by_trigger_message")
    op.execute("DROP INDEX IF EXISTS app.messages_by_routed_message")

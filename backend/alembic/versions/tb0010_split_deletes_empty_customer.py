"""EA-12 v2 增量迁移：拆分可以删除被拆空、从没确认过的客户，不论谁拆分（PO 2026-12-24 决定 (b)）。

背景：成员拆分同事建的客户、把它的记录全部拆走后，客户留成一个空壳（卡片“未命名客户”、详情
“等待整理结果”，导出摘要算未确认、待处理数不算）。tb0003 的 ``leads_delete`` 只允许创建人或
管理员删除，所以服务层不能替非创建人删除它。

这里只替换 ``leads_delete`` 策略，加一个分支：客户从没确认过（``confirmed_data`` 为 NULL、
``version = 0``、``confirmed_draft_id`` 为 NULL），会话里没有任何记录，也没有待确认草稿时，
本团队成员都可以删除。其他条件（本团队、创建人或管理员）不变。

- 只有拆分走这条路：``DELETE /leads/{id}`` 和删除预览在服务层仍然要求创建人或管理员
  （``require_creator_or_admin``）；拆分在同一个事务、同一把客户行锁下先删记录、再按
  ``review.empties_customer`` 决定删除客户，删不到行就整个拆分回滚。
- 不用 SECURITY DEFINER 函数，条件直接写在策略里。
- 下面两个 NOT EXISTS 子查询在调用者自己的 RLS 下执行：现在本团队成员能看到客户会话的全部记录
  和客户的全部草稿，所以“看不到 = 不存在”成立。**以后如果收窄客户会话记录、会话或草稿的可见范围，
  必须重新审视这条策略**，否则看不到的记录或草稿会让客户被误删。
- 以后任何给客户写记录或草稿的路径都必须先拿客户行锁（ADR 0014 增补 C.7），拆分在这把锁下
  数记录、决定删除。

不新增授权，不回填。可重复执行：先 ``DROP POLICY IF EXISTS`` 再 ``CREATE``。
降级：恢复 tb0003 的策略原文。

迁移只导入 ``alembic.op``，不读取本文件以外的任何内容。推送后按字节冻结
（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0010"
down_revision = "tb0009"
branch_labels = None
depends_on = None

T = "team_id = (SELECT app.current_team_id())"
ME = "(SELECT app.current_user_id())"
ADMIN = "(SELECT app.current_is_admin())"

#: tb0003 的 ``leads_delete``（降级恢复成这一句）。
OLD_DELETE_USING = f"{T} AND (created_by = {ME} OR {ADMIN})"

#: 拆空的客户：从没确认过、客户会话里没有记录、没有待确认草稿（结构元测试的期望值）。
#: 客户表没有会话列，会话用 ``lead_id`` 指向客户，所以记录经会话关联到客户。
EMPTY_NEVER_CONFIRMED = (
    "confirmed_data IS NULL AND version = 0 AND confirmed_draft_id IS NULL "
    "AND NOT EXISTS (SELECT 1 FROM app.conversations c JOIN app.messages m "
    "ON m.team_id = c.team_id AND m.conversation_id = c.id "
    "WHERE c.team_id = leads.team_id AND c.lead_id = leads.id) "
    "AND NOT EXISTS (SELECT 1 FROM app.lead_drafts d "
    "WHERE d.team_id = leads.team_id AND d.lead_id = leads.id AND d.status = 'pending')"
)
NEW_DELETE_USING = f"{T} AND (created_by = {ME} OR {ADMIN} OR ({EMPTY_NEVER_CONFIRMED}))"


def replace_delete_policy(using: str) -> None:
    op.execute("DROP POLICY IF EXISTS leads_delete ON app.leads")
    op.execute(f"CREATE POLICY leads_delete ON app.leads FOR DELETE TO app_runtime USING ({using})")


def upgrade() -> None:
    replace_delete_policy(NEW_DELETE_USING)


def downgrade() -> None:
    replace_delete_policy(OLD_DELETE_USING)

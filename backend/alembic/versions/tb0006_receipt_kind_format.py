"""EA-22 增量迁移：提交回执的种类从固定两种放宽为格式检查。

ADR 0014 第 7 节（EA-22 增补）：回执从“客户、记录”两种扩展到所有带提交 ID 的写操作
（新建/修改展会、编辑/确认草稿、AI 整理）。tb0002 的列约束
``CHECK (kind IN ('message', 'lead'))`` 每加一种操作就要一次迁移；改为只检查格式：
小写字母和下划线、1–32 个字符。允许哪些值由应用代码的枚举维护
（``app/shared/domain/receipts.py`` 的 ``ReceiptKind``，单元测试核对它满足这里的格式）。

只改这一个约束：不动数据、授权和 RLS 策略。约束名沿用 PostgreSQL 给列约束自动起的名字
``sync_receipts_kind_check``，降级后与 tb0002 建的库完全相同。

可重复执行：``DROP CONSTRAINT IF EXISTS`` 加 ``ADD CONSTRAINT``；停在 tb0005 的库升级后与新库相同。
现有数据只有 'message'/'lead'，都满足新格式，所以 ADD 时的全表校验不会失败。

降级：已有新种类的回执时拒绝降级（恢复旧约束会失败，删除这些回执会让前端误以为提交没成功）；
没有时恢复 tb0002 的约束。

迁移冻结规则：本文件推送后按字节冻结（``backend/alembic/versions.sha256``），
以后的变化写新 revision。
"""

from alembic import op

revision = "tb0006"
down_revision = "tb0005"
branch_labels = None
depends_on = None

TABLE = "app.sync_receipts"
CONSTRAINT = "sync_receipts_kind_check"
KIND_FORMAT = "^[a-z_]{1,32}$"
OLD_KINDS = ("message", "lead")


def replace_constraint(check: str) -> None:
    op.execute(f"ALTER TABLE {TABLE} DROP CONSTRAINT IF EXISTS {CONSTRAINT}")
    op.execute(f"ALTER TABLE {TABLE} ADD CONSTRAINT {CONSTRAINT} CHECK ({check})")


def upgrade() -> None:
    replace_constraint(f"kind ~ '{KIND_FORMAT}'")


def downgrade() -> None:
    old = ", ".join(f"'{kind}'" for kind in OLD_KINDS)
    op.execute(f"""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM {TABLE} WHERE kind NOT IN ({old})) THEN
            RAISE EXCEPTION 'Receipts with kinds newer than tb0005 exist; refusing downgrade';
        END IF; END $$""")
    replace_constraint(f"kind IN ({old})")

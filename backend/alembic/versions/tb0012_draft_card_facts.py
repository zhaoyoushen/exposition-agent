"""EA-09：草稿记下名片上的值和名片、口述的冲突项（ADR 0019，架构师 2026-12-25 同意）。

``app.lead_drafts`` 加两列，都可空、没有默认值、不回填（已有草稿保持 NULL）：

- ``source_conflicts``：这份草稿里名片和口述不一致的项，JSON 数组；
- ``card_facts``：这位客户目前从名片得到的值，JSON 对象，用来判断后来的口述是否和名片冲突。

两列只随 INSERT 写入：表级已有 INSERT 权限，UPDATE 是列级授权（tb0003），这里不加，
所以应用角色改不了。照片不入库，两列里也没有图片内容。

列已经存在时直接失败（不写 ``IF NOT EXISTS``）：否则会连 CHECK 一起跳过，迁移却显示成功。
降级删掉两列。
迁移只导入 ``alembic.op``，不读取本文件以外的任何内容。推送后按字节冻结
（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0012"
down_revision = "tb0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE app.lead_drafts ADD COLUMN source_conflicts jsonb "
        "CONSTRAINT lead_drafts_source_conflicts_check "
        "CHECK (source_conflicts IS NULL OR jsonb_typeof(source_conflicts) = 'array')"
    )
    op.execute(
        "ALTER TABLE app.lead_drafts ADD COLUMN card_facts jsonb "
        "CONSTRAINT lead_drafts_card_facts_check "
        "CHECK (card_facts IS NULL OR jsonb_typeof(card_facts) = 'object')"
    )


def downgrade() -> None:
    op.execute("ALTER TABLE app.lead_drafts DROP COLUMN IF EXISTS card_facts")
    op.execute("ALTER TABLE app.lead_drafts DROP COLUMN IF EXISTS source_conflicts")

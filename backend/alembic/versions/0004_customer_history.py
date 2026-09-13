"""M3 客户历史：稳定序号、输入快照、可追溯的草稿替代。"""

from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE app.messages ADD COLUMN sequence integer")
    op.execute("""WITH numbered AS (
        SELECT id,row_number() OVER(PARTITION BY conversation_id ORDER BY recorded_at,id) AS seq
        FROM app.messages)
        UPDATE app.messages m SET sequence=n.seq FROM numbered n WHERE n.id=m.id""")
    op.execute("ALTER TABLE app.messages ALTER COLUMN sequence SET NOT NULL")
    op.execute("""ALTER TABLE app.messages ADD CONSTRAINT message_sequence_unique
        UNIQUE(owner_id,conversation_id,sequence)""")
    op.execute("ALTER TABLE app.processing_runs ADD COLUMN context_snapshot jsonb")
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT lead_drafts_status_check")
    op.execute("""ALTER TABLE app.lead_drafts ADD CONSTRAINT lead_drafts_status_check
        CHECK(status IN ('pending','confirmed','superseded'))""")
    op.execute("ALTER TABLE app.lead_drafts ADD COLUMN changed_fields jsonb NOT NULL DEFAULT '[]'")


def downgrade() -> None:
    # 已有 superseded 历史不能安全压回旧状态，拒绝有损降级；正常升级无此限制。
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT lead_drafts_status_check")
    op.execute("""ALTER TABLE app.lead_drafts ADD CONSTRAINT lead_drafts_status_check
        CHECK(status IN ('pending','confirmed'))""")
    op.execute("ALTER TABLE app.lead_drafts DROP COLUMN changed_fields")
    op.execute("ALTER TABLE app.processing_runs DROP COLUMN context_snapshot")
    op.execute("ALTER TABLE app.messages DROP COLUMN sequence CASCADE")

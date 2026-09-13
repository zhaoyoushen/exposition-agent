"""删除草稿时只清除 run 的 draft_id，避免跨级联路径互相阻挡删除。"""

from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE app.processing_runs DROP CONSTRAINT processing_runs_owner_id_draft_id_fkey"
    )
    op.execute("""ALTER TABLE app.processing_runs
        ADD CONSTRAINT processing_runs_owner_id_draft_id_fkey
        FOREIGN KEY(owner_id,draft_id) REFERENCES app.lead_drafts(owner_id,id)
        ON DELETE SET NULL (draft_id)""")


def downgrade() -> None:
    op.execute(
        "ALTER TABLE app.processing_runs DROP CONSTRAINT processing_runs_owner_id_draft_id_fkey"
    )
    op.execute("""ALTER TABLE app.processing_runs
        ADD CONSTRAINT processing_runs_owner_id_draft_id_fkey
        FOREIGN KEY(owner_id,draft_id) REFERENCES app.lead_drafts(owner_id,id)""")

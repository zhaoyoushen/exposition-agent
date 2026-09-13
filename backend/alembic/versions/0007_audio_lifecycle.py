"""音频解码元数据、保留期限及可重试删除清单；旧数据获得迁移日起七天缓冲。"""

from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE app.audio_assets DROP CONSTRAINT audio_assets_status_check")
    op.execute("""ALTER TABLE app.audio_assets ADD CONSTRAINT audio_assets_status_check
        CHECK(status IN ('pending','uploaded','deleting','deleted'))""")
    op.execute("""ALTER TABLE app.audio_assets
        ADD COLUMN duration_ms integer CHECK(duration_ms BETWEEN 1 AND 180500),
        ADD COLUMN expires_at timestamptz NOT NULL DEFAULT (now()+interval '7 days'),
        ADD COLUMN cleanup_after timestamptz NOT NULL DEFAULT now(),
        ADD COLUMN cleanup_attempts integer NOT NULL DEFAULT 0,
        ADD COLUMN deleted_at timestamptz""")
    op.execute("CREATE INDEX audio_cleanup ON app.audio_assets(cleanup_after,expires_at)")


def downgrade() -> None:
    op.execute("""DO $$ BEGIN IF EXISTS(SELECT 1 FROM app.audio_assets
        WHERE status IN ('deleting','deleted')) THEN
        RAISE EXCEPTION 'Deletion tombstones must not be discarded'; END IF; END $$""")
    op.execute("DROP INDEX app.audio_cleanup")
    op.execute("""ALTER TABLE app.audio_assets DROP COLUMN duration_ms, DROP COLUMN expires_at,
        DROP COLUMN cleanup_after, DROP COLUMN cleanup_attempts, DROP COLUMN deleted_at""")
    op.execute("ALTER TABLE app.audio_assets DROP CONSTRAINT audio_assets_status_check")
    op.execute("ALTER TABLE app.audio_assets ADD CHECK(status IN ('pending','uploaded'))")

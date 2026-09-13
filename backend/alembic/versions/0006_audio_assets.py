"""私有音频元数据；删除会话时保留对象清理线索，不静默丢掉存储路径。"""

from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""CREATE TABLE app.audio_assets (
        owner_id uuid NOT NULL,
        id uuid NOT NULL,
        conversation_id uuid,
        original_conversation_id uuid NOT NULL,
        content_type text NOT NULL CHECK(content_type IN ('audio/webm','audio/mp4','audio/ogg')),
        sha256 text NOT NULL CHECK(length(sha256)=64),
        byte_size integer NOT NULL CHECK(byte_size BETWEEN 1 AND 10485760),
        status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','uploaded')),
        created_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(owner_id,id),
        FOREIGN KEY(owner_id,conversation_id) REFERENCES app.conversations(owner_id,id)
            ON DELETE SET NULL (conversation_id)
    )""")
    op.execute(
        "CREATE INDEX audio_conversation ON app.audio_assets(owner_id,conversation_id,created_at)"
    )
    op.execute("ALTER TABLE app.audio_assets ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE app.audio_assets FORCE ROW LEVEL SECURITY")
    op.execute("""CREATE POLICY audio_owner ON app.audio_assets
        USING (owner_id = nullif(current_setting('app.user_id',true),'')::uuid)
        WITH CHECK (owner_id = nullif(current_setting('app.user_id',true),'')::uuid)""")
    op.execute("REVOKE ALL ON app.audio_assets FROM PUBLIC, anon, authenticated")
    op.execute("GRANT SELECT,INSERT,UPDATE,DELETE ON app.audio_assets TO app_runtime")


def downgrade() -> None:
    # 不能因降级丢掉仍需清理的对象清单。
    op.execute("""DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM app.audio_assets) THEN
            RAISE EXCEPTION 'Audio assets must be cleared before downgrade';
        END IF; END $$""")
    op.execute("DROP TABLE app.audio_assets")

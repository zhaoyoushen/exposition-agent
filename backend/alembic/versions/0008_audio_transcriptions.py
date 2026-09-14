"""转写结果独立持久化；会话删除级联文本，录音到期不删除已保存文字。"""

from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""CREATE TABLE app.audio_transcriptions (
        owner_id uuid NOT NULL,
        audio_id uuid NOT NULL,
        conversation_id uuid NOT NULL,
        status text NOT NULL CHECK(status IN ('running','succeeded','failed')),
        attempt_id uuid NOT NULL,
        started_at timestamptz NOT NULL DEFAULT now(),
        finished_at timestamptz,
        model_id text NOT NULL,
        original_text text,
        error_code text,
        message_id uuid,
        PRIMARY KEY(owner_id,audio_id),
        FOREIGN KEY(owner_id,audio_id) REFERENCES app.audio_assets(owner_id,id),
        FOREIGN KEY(owner_id,conversation_id) REFERENCES app.conversations(owner_id,id)
            ON DELETE CASCADE,
        FOREIGN KEY(owner_id,message_id) REFERENCES app.messages(owner_id,id)
            ON DELETE SET NULL (message_id),
        CHECK(original_text IS NULL OR length(original_text) BETWEEN 1 AND 20000),
        CHECK(status <> 'succeeded' OR original_text IS NOT NULL)
    )""")
    op.execute("ALTER TABLE app.audio_transcriptions ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE app.audio_transcriptions FORCE ROW LEVEL SECURITY")
    op.execute("""CREATE POLICY transcription_owner ON app.audio_transcriptions
        USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)
        WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)""")
    op.execute("REVOKE ALL ON app.audio_transcriptions FROM PUBLIC,anon,authenticated")
    op.execute("GRANT SELECT,INSERT,UPDATE,DELETE ON app.audio_transcriptions TO app_runtime")


def downgrade() -> None:
    op.execute("""DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM app.audio_transcriptions) THEN
            RAISE EXCEPTION 'Preserve transcription data before downgrade';
        END IF; END $$""")
    op.execute("DROP TABLE app.audio_transcriptions")

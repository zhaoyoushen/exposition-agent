"""客户历史滚动摘要；原消息不修改，覆盖范围由仓储确定而非模型声明。"""

from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""CREATE TABLE app.conversation_summaries (
        owner_id uuid NOT NULL,
        conversation_id uuid NOT NULL,
        content text NOT NULL CHECK(length(content) BETWEEN 1 AND 3000),
        through_sequence integer NOT NULL CHECK(through_sequence > 0),
        through_message_id uuid NOT NULL,
        version integer NOT NULL CHECK(version > 0),
        model_id text NOT NULL,
        prompt_version text NOT NULL,
        token_usage jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(owner_id,conversation_id),
        FOREIGN KEY(owner_id,conversation_id) REFERENCES app.conversations(owner_id,id)
            ON DELETE CASCADE,
        FOREIGN KEY(owner_id,through_message_id) REFERENCES app.messages(owner_id,id)
            DEFERRABLE INITIALLY DEFERRED
    )""")
    op.execute("ALTER TABLE app.conversation_summaries ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE app.conversation_summaries FORCE ROW LEVEL SECURITY")
    op.execute("""CREATE POLICY summary_owner ON app.conversation_summaries
        USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)
        WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)""")
    op.execute("REVOKE ALL ON app.conversation_summaries FROM PUBLIC,anon,authenticated")
    op.execute("GRANT SELECT,INSERT,UPDATE,DELETE ON app.conversation_summaries TO app_runtime")


def downgrade() -> None:
    op.execute("""DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM app.conversation_summaries) THEN
            RAISE EXCEPTION 'Preserve summaries before downgrade';
        END IF; END $$""")
    op.execute("DROP TABLE app.conversation_summaries")

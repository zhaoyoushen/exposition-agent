"""M2：客户、单次录入会话、原文、草稿和处理运行；所有外键包含归属。"""

from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE app.leads (
            id uuid PRIMARY KEY, owner_id uuid NOT NULL, exhibition_id uuid NOT NULL,
            confirmed_data jsonb, version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_id,id),
            FOREIGN KEY(owner_id,exhibition_id)
                REFERENCES app.exhibitions(owner_id,id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE TABLE app.conversations (
            id uuid PRIMARY KEY, owner_id uuid NOT NULL, lead_id uuid NOT NULL,
            UNIQUE(owner_id,id), UNIQUE(owner_id,lead_id),
            FOREIGN KEY(owner_id,lead_id) REFERENCES app.leads(owner_id,id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE TABLE app.messages (
            id uuid PRIMARY KEY, owner_id uuid NOT NULL, conversation_id uuid NOT NULL,
            client_message_id uuid NOT NULL, content text NOT NULL
                CHECK(length(trim(content)) BETWEEN 1 AND 12000),
            recorded_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE(owner_id,id), UNIQUE(owner_id,client_message_id),
            FOREIGN KEY(owner_id,conversation_id)
                REFERENCES app.conversations(owner_id,id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE TABLE app.lead_drafts (
            id uuid PRIMARY KEY, owner_id uuid NOT NULL, lead_id uuid NOT NULL,
            base_version integer NOT NULL, revision integer NOT NULL DEFAULT 1,
            candidate_data jsonb NOT NULL, status text NOT NULL DEFAULT 'pending'
                CHECK(status IN ('pending','confirmed')),
            created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(owner_id,id),
            FOREIGN KEY(owner_id,lead_id) REFERENCES app.leads(owner_id,id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE TABLE app.processing_runs (
            id uuid PRIMARY KEY, owner_id uuid NOT NULL, message_id uuid NOT NULL,
            attempt_id uuid NOT NULL, status text NOT NULL
                CHECK(status IN ('running','succeeded','failed')),
            model_id text NOT NULL, prompt_version text NOT NULL,
            schema_version text NOT NULL DEFAULT 'lead-fields-v1',
            draft_id uuid, error_code text, token_usage jsonb,
            calls integer NOT NULL DEFAULT 0, latency_ms integer,
            started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
            UNIQUE(owner_id,id), UNIQUE(owner_id,attempt_id),
            FOREIGN KEY(owner_id,message_id) REFERENCES app.messages(owner_id,id) ON DELETE CASCADE,
            FOREIGN KEY(owner_id,draft_id) REFERENCES app.lead_drafts(owner_id,id)
        )
    """)
    op.execute("CREATE INDEX leads_by_exhibition ON app.leads(owner_id,exhibition_id,updated_at)")
    op.execute("CREATE INDEX messages_by_conversation ON app.messages(owner_id,conversation_id)")
    op.execute("CREATE INDEX runs_by_message ON app.processing_runs(owner_id,message_id)")
    op.execute("""CREATE UNIQUE INDEX one_pending_draft ON app.lead_drafts(owner_id,lead_id)
                  WHERE status='pending'""")
    op.execute("""CREATE UNIQUE INDEX one_running_message
                  ON app.processing_runs(owner_id,message_id)
                  WHERE status='running'""")
    for table in ("leads", "conversations", "messages", "lead_drafts", "processing_runs"):
        op.execute(f"ALTER TABLE app.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE app.{table} FORCE ROW LEVEL SECURITY")
        op.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON app.{table} TO app_runtime")
        op.execute(f"""CREATE POLICY owner_only ON app.{table} TO app_runtime
            USING(owner_id = nullif(current_setting('app.user_id',true),'')::uuid)
            WITH CHECK(owner_id = nullif(current_setting('app.user_id',true),'')::uuid)""")


def downgrade() -> None:
    for table in ("processing_runs", "lead_drafts", "messages", "conversations", "leads"):
        op.execute(f"DROP TABLE app.{table}")

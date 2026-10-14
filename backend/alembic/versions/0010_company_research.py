"""公司公开资料调查与客户确认资料分表保存。"""

from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""CREATE TABLE app.company_research (
        id uuid PRIMARY KEY, owner_id uuid NOT NULL, lead_id uuid NOT NULL,
        request_id uuid NOT NULL, company text NOT NULL, country text,
        status text NOT NULL CHECK(status IN ('running','succeeded','no_evidence','failed')),
        summary text, sources jsonb NOT NULL DEFAULT '[]'::jsonb,
        model_id text NOT NULL, searched_at timestamptz NOT NULL DEFAULT now(),
        UNIQUE(owner_id,request_id),
        FOREIGN KEY(owner_id,lead_id) REFERENCES app.leads(owner_id,id) ON DELETE CASCADE
    )""")
    op.execute("""CREATE INDEX company_research_by_lead
        ON app.company_research(owner_id,lead_id,searched_at DESC)""")
    op.execute("ALTER TABLE app.company_research ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE app.company_research FORCE ROW LEVEL SECURITY")
    op.execute("""CREATE POLICY company_research_owner ON app.company_research TO app_runtime
        USING(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)
        WITH CHECK(owner_id=nullif(current_setting('app.user_id',true),'')::uuid)""")
    op.execute("REVOKE ALL ON app.company_research FROM PUBLIC,anon,authenticated")
    op.execute("GRANT SELECT,INSERT,UPDATE,DELETE ON app.company_research TO app_runtime")


def downgrade() -> None:
    op.execute("""DO $$ BEGIN
        IF EXISTS(SELECT 1 FROM app.company_research) THEN
            RAISE EXCEPTION 'Preserve company research before downgrade';
        END IF; END $$""")
    op.execute("DROP TABLE app.company_research")

"""M1：私有业务 schema、展会与 profile、RLS 和跨表归属约束。"""

from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    # 不暴露 app schema 给 Supabase Data API；前端只通过 FastAPI 读写业务数据。
    op.execute("CREATE SCHEMA app")
    op.execute("REVOKE ALL ON SCHEMA app FROM PUBLIC")
    op.execute("GRANT USAGE ON SCHEMA app TO app_runtime")
    op.execute("""
        CREATE TABLE app.exhibitions (
            id uuid PRIMARY KEY,
            owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
            name varchar(120) NOT NULL CHECK (length(trim(name)) > 0),
            timezone varchar(100) NOT NULL,
            start_date date,
            end_date date,
            default_owner_name varchar(120),
            created_at timestamptz NOT NULL,
            updated_at timestamptz NOT NULL,
            UNIQUE(owner_id, id),
            CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
        )
    """)
    op.execute(
        "CREATE INDEX exhibitions_owner_updated ON app.exhibitions(owner_id, updated_at DESC)"
    )
    op.execute("""
        CREATE TABLE app.profiles (
            owner_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
            company_background text NOT NULL DEFAULT '',
            product_glossary text NOT NULL DEFAULT '',
            last_exhibition_id uuid,
            FOREIGN KEY (owner_id, last_exhibition_id)
                REFERENCES app.exhibitions(owner_id, id)
        )
    """)
    for table in ("exhibitions", "profiles"):
        op.execute(f"ALTER TABLE app.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE app.{table} FORCE ROW LEVEL SECURITY")
        op.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON app.{table} TO app_runtime")
        op.execute(f"""
            CREATE POLICY owner_only ON app.{table} TO app_runtime
            USING (owner_id = nullif(current_setting('app.user_id', true), '')::uuid)
            WITH CHECK (owner_id = nullif(current_setting('app.user_id', true), '')::uuid)
        """)


def downgrade() -> None:
    # 仅用于明确的开发回退；正常启动永远不会自动执行 downgrade。
    op.execute("DROP TABLE app.profiles")
    op.execute("DROP TABLE app.exhibitions")
    op.execute("DROP SCHEMA app")

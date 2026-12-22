"""团队基线 2/3：业务表、复合外键、CHECK 和索引（ADR 0014 第 3、7 节）。

规则：
- 每张业务表都有 ``team_id NOT NULL``，并直接 ``REFERENCES teams ON DELETE CASCADE``，
  删除团队时每张表都从 ``teams`` 直接级联；
- 用户动作产生的行有 ``created_by``，外键 ``(team_id, created_by) → team_members``，
  默认 ``NO ACTION``（语句结束才检查），证明“录入时此人是该团队成员”；
- 原来的 ``(owner_id, x)`` 复合外键全部换成 ``(team_id, x)``，子记录不可能挂到别的团队；
- 冗余的类型列（``conversation_kind``、``message_kind`` 等）加复合外键加 CHECK，
  让派生表只能指向客户会话、私人随手记的持有人与会话保持一致。

本文件只建表；RLS、授权和触发器在 tb0003。
"""

from alembic import op

revision = "tb0002"
down_revision = "tb0001"
branch_labels = None
depends_on = None

BUSINESS_TABLES = (
    "exhibitions",
    "member_preferences",
    "leads",
    "conversations",
    "messages",
    "lead_drafts",
    "processing_runs",
    "conversation_summaries",
    "sync_receipts",
)

TEAM_FK = "team_id uuid NOT NULL REFERENCES app.teams(id) ON DELETE CASCADE"
MEMBER_FK = "FOREIGN KEY (team_id, created_by) REFERENCES app.team_members(team_id, user_id)"


def upgrade() -> None:
    op.execute(f"""
        CREATE TABLE app.exhibitions (
            id uuid PRIMARY KEY,
            {TEAM_FK},
            created_by uuid NOT NULL,
            name varchar(120) NOT NULL CHECK (length(trim(name)) > 0),
            timezone varchar(100) NOT NULL,
            start_date date,
            end_date date,
            default_owner_name varchar(120),
            created_at timestamptz NOT NULL,
            updated_at timestamptz NOT NULL,
            UNIQUE (team_id, id),
            {MEMBER_FK},
            CHECK (end_date IS NULL OR start_date IS NULL OR end_date >= start_date)
        )
    """)
    op.execute("CREATE INDEX exhibitions_team_updated ON app.exhibitions(team_id, updated_at DESC)")
    # 个人在团队内的偏好；不放在 team_members，app_runtime 因此完全不用写成员表。
    op.execute(f"""
        CREATE TABLE app.member_preferences (
            {TEAM_FK},
            user_id uuid NOT NULL,
            last_exhibition_id uuid,
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (team_id, user_id),
            FOREIGN KEY (team_id, user_id) REFERENCES app.team_members(team_id, user_id),
            FOREIGN KEY (team_id, last_exhibition_id) REFERENCES app.exhibitions(team_id, id)
        )
    """)
    # confirmed_by/confirmed_at/confirmed_draft_id 只由确认触发器写入（tb0003）。
    op.execute(f"""
        CREATE TABLE app.leads (
            id uuid PRIMARY KEY,
            {TEAM_FK},
            created_by uuid NOT NULL,
            exhibition_id uuid NOT NULL,
            -- 只检查“是 JSON 对象”；字段清单只在 LeadFieldsV1 里维护，读取方对坏数据要容错。
            confirmed_data jsonb
                CHECK (confirmed_data IS NULL OR jsonb_typeof(confirmed_data) = 'object'),
            version integer NOT NULL DEFAULT 0 CHECK (version >= 0),
            confirmed_by uuid,
            confirmed_at timestamptz,
            confirmed_draft_id uuid,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (team_id, id),
            {MEMBER_FK},
            FOREIGN KEY (team_id, confirmed_by) REFERENCES app.team_members(team_id, user_id),
            FOREIGN KEY (team_id, exhibition_id)
                REFERENCES app.exhibitions(team_id, id) ON DELETE CASCADE
        )
    """)
    op.execute("CREATE INDEX leads_by_exhibition ON app.leads(team_id, exhibition_id, updated_at)")
    # kind='lead' 是客户会话；kind='notes' 是每人每个展会一份的私人随手记。
    op.execute(f"""
        CREATE TABLE app.conversations (
            id uuid PRIMARY KEY,
            {TEAM_FK},
            created_by uuid NOT NULL,
            kind text NOT NULL CHECK (kind IN ('lead', 'notes')),
            exhibition_id uuid NOT NULL,
            lead_id uuid,
            notes_holder_id uuid,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            CHECK ((kind = 'lead') = (lead_id IS NOT NULL)),
            CHECK ((kind = 'notes') = (notes_holder_id IS NOT NULL)),
            UNIQUE (team_id, id),
            UNIQUE (team_id, id, kind),
            UNIQUE (team_id, id, notes_holder_id),
            UNIQUE (team_id, lead_id),
            UNIQUE (team_id, lead_id, id),
            {MEMBER_FK},
            FOREIGN KEY (team_id, notes_holder_id)
                REFERENCES app.team_members(team_id, user_id),
            FOREIGN KEY (team_id, lead_id) REFERENCES app.leads(team_id, id) ON DELETE CASCADE,
            FOREIGN KEY (team_id, exhibition_id)
                REFERENCES app.exhibitions(team_id, id) ON DELETE CASCADE
        )
    """)
    op.execute("""
        CREATE UNIQUE INDEX one_notes_conversation
            ON app.conversations(team_id, exhibition_id, notes_holder_id) WHERE kind = 'notes'
    """)
    # created_by 是录入人，notes_holder_id 是随手记持有人：Q3 转交后两者不同。
    op.execute(f"""
        CREATE TABLE app.messages (
            id uuid PRIMARY KEY,
            {TEAM_FK},
            created_by uuid NOT NULL,
            conversation_id uuid NOT NULL,
            conversation_kind text NOT NULL CHECK (conversation_kind IN ('lead', 'notes')),
            notes_holder_id uuid,
            client_message_id uuid NOT NULL,
            content text NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 12000),
            sequence integer NOT NULL CHECK (sequence > 0),
            recorded_at timestamptz NOT NULL DEFAULT now(),
            client_captured_at timestamptz,
            captured_at timestamptz NOT NULL,
            captured_at_corrected boolean NOT NULL DEFAULT false,
            resolution text CHECK (resolution IN ('needs_selection', 'note', 'customer')),
            routed_message_id uuid,
            CHECK ((conversation_kind = 'notes') = (notes_holder_id IS NOT NULL)),
            CHECK (captured_at_corrected = false OR client_captured_at IS NOT NULL),
            UNIQUE (team_id, id),
            UNIQUE (team_id, client_message_id),
            UNIQUE (team_id, id, conversation_kind),
            UNIQUE (team_id, id, conversation_id, created_by, conversation_kind),
            CONSTRAINT message_sequence_unique UNIQUE (team_id, conversation_id, sequence),
            {MEMBER_FK},
            FOREIGN KEY (team_id, conversation_id, conversation_kind)
                REFERENCES app.conversations(team_id, id, kind) ON DELETE CASCADE,
            FOREIGN KEY (team_id, conversation_id, notes_holder_id)
                REFERENCES app.conversations(team_id, id, notes_holder_id),
            FOREIGN KEY (team_id, routed_message_id)
                REFERENCES app.messages(team_id, id) ON DELETE SET NULL (routed_message_id)
        )
    """)
    # confirmer_id：AI 草稿等于触发记录的录入人（五列外键强制），手工草稿等于发起人（策略强制）。
    # conversation_id 是该客户的会话（外键 A 保证与 lead_id 对应），外键 B 让触发记录必须在
    # 同一个会话里：草稿不能借别的客户里的记录来获得确认权（QA EA-QA-06 D1）。
    op.execute(f"""
        CREATE TABLE app.lead_drafts (
            id uuid PRIMARY KEY,
            {TEAM_FK},
            created_by uuid NOT NULL,
            lead_id uuid NOT NULL,
            conversation_id uuid NOT NULL,
            base_version integer NOT NULL,
            revision integer NOT NULL DEFAULT 1,
            candidate_data jsonb NOT NULL CHECK (jsonb_typeof(candidate_data) = 'object'),
            changed_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
            status text NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'confirmed', 'superseded')),
            trigger_message_id uuid,
            trigger_message_kind text CHECK (trigger_message_kind = 'lead'),
            confirmer_id uuid NOT NULL,
            confirmed_at timestamptz,
            created_at timestamptz NOT NULL DEFAULT now(),
            CHECK ((trigger_message_id IS NULL) = (trigger_message_kind IS NULL)),
            UNIQUE (team_id, id),
            {MEMBER_FK},
            FOREIGN KEY (team_id, confirmer_id) REFERENCES app.team_members(team_id, user_id),
            FOREIGN KEY (team_id, lead_id) REFERENCES app.leads(team_id, id) ON DELETE CASCADE,
            FOREIGN KEY (team_id, lead_id, conversation_id)
                REFERENCES app.conversations(team_id, lead_id, id) ON DELETE CASCADE,
            FOREIGN KEY (
                team_id, trigger_message_id, conversation_id, confirmer_id, trigger_message_kind
            )
                REFERENCES app.messages(team_id, id, conversation_id, created_by, conversation_kind)
                ON DELETE SET NULL (trigger_message_id, trigger_message_kind)
        )
    """)
    op.execute("""
        CREATE UNIQUE INDEX one_pending_draft
            ON app.lead_drafts(team_id, lead_id) WHERE status = 'pending'
    """)
    # 客户指向“确认时的草稿”；草稿随客户级联删除，NO ACTION 在语句结束检查，二者同删可通过。
    op.execute("""
        ALTER TABLE app.leads ADD CONSTRAINT leads_confirmed_draft_fk
            FOREIGN KEY (team_id, confirmed_draft_id) REFERENCES app.lead_drafts(team_id, id)
    """)
    op.execute(f"""
        CREATE TABLE app.processing_runs (
            id uuid PRIMARY KEY,
            {TEAM_FK},
            created_by uuid NOT NULL,
            message_id uuid NOT NULL,
            message_kind text NOT NULL DEFAULT 'lead' CHECK (message_kind = 'lead'),
            attempt_id uuid NOT NULL,
            status text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
            model_id text NOT NULL,
            prompt_version text NOT NULL,
            schema_version text NOT NULL DEFAULT 'lead-fields-v1',
            draft_id uuid,
            error_code text,
            token_usage jsonb,
            calls integer NOT NULL DEFAULT 0,
            latency_ms integer,
            context_snapshot jsonb,
            started_at timestamptz NOT NULL DEFAULT now(),
            finished_at timestamptz,
            UNIQUE (team_id, id),
            UNIQUE (team_id, attempt_id),
            {MEMBER_FK},
            FOREIGN KEY (team_id, message_id, message_kind)
                REFERENCES app.messages(team_id, id, conversation_kind) ON DELETE CASCADE,
            FOREIGN KEY (team_id, draft_id)
                REFERENCES app.lead_drafts(team_id, id) ON DELETE SET NULL (draft_id)
        )
    """)
    op.execute("CREATE INDEX runs_by_message ON app.processing_runs(team_id, message_id)")
    op.execute("""
        CREATE UNIQUE INDEX one_running_message
            ON app.processing_runs(team_id, message_id) WHERE status = 'running'
    """)
    # 摘要只能指向客户会话；覆盖的最后一条记录被删时摘要随之删除（ON DELETE CASCADE）。
    op.execute(f"""
        CREATE TABLE app.conversation_summaries (
            {TEAM_FK},
            conversation_id uuid NOT NULL,
            conversation_kind text NOT NULL DEFAULT 'lead' CHECK (conversation_kind = 'lead'),
            content text NOT NULL CHECK (length(content) BETWEEN 1 AND 3000),
            through_sequence integer NOT NULL CHECK (through_sequence > 0),
            through_message_id uuid NOT NULL,
            version integer NOT NULL CHECK (version > 0),
            model_id text NOT NULL,
            prompt_version text NOT NULL,
            token_usage jsonb NOT NULL DEFAULT '{{}}'::jsonb,
            updated_at timestamptz NOT NULL DEFAULT now(),
            updated_by uuid NOT NULL,
            PRIMARY KEY (team_id, conversation_id),
            FOREIGN KEY (team_id, updated_by) REFERENCES app.team_members(team_id, user_id),
            FOREIGN KEY (team_id, conversation_id, conversation_kind)
                REFERENCES app.conversations(team_id, id, kind) ON DELETE CASCADE,
            FOREIGN KEY (team_id, through_message_id)
                REFERENCES app.messages(team_id, id) ON DELETE CASCADE
                DEFERRABLE INITIALLY DEFERRED
        )
    """)
    # 个人回执：不按团队隔离，被移除或换团队后仍能查到自己哪些 ID 已入库（第 7 节）。
    op.execute("""
        CREATE TABLE app.sync_receipts (
            user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
            client_id uuid NOT NULL,
            kind text NOT NULL CHECK (kind IN ('message', 'lead')),
            accepted_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY (user_id, client_id)
        )
    """)


def downgrade() -> None:
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM app.exhibitions) OR EXISTS (SELECT 1 FROM app.sync_receipts) THEN
            RAISE EXCEPTION 'Business data exists; refusing lossy downgrade';
        END IF; END $$""")
    op.execute("ALTER TABLE app.leads DROP CONSTRAINT leads_confirmed_draft_fk")
    for table in reversed(BUSINESS_TABLES):
        op.execute(f"DROP TABLE app.{table}")

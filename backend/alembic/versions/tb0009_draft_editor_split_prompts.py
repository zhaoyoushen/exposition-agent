"""EA-18 + EA-12 增量迁移：草稿的最后编辑人和 AI 原值、多位客户提示（ADR 0014 增补 B.1、A.5、C）。

一、``lead_drafts`` 新增三列，都可空，都**不授予 UPDATE**：

- ``updated_by uuid``、``updated_at timestamptz``：最后一次编辑这份草稿的人和时间（增补 B.1）。
  两列同时为 NULL（创建后没被编辑过）或同时有值。``updated_by`` 加成员外键
  ``(team_id, updated_by) → team_members``，和 ``created_by``、``confirmer_id`` 一样；
  成员只做软删除，外键不会挡住被移除成员的历史。
  **只由草稿触发器写**：``lead_drafts_guard`` 的编辑分支（内容、变更清单或 revision 变化，
  并通过确认人或管理员检查之后）写入 ``app.current_user_id()`` 和 ``now()``。BEFORE 触发器改
  ``NEW`` 的列不受列级权限约束，所以“触发器能写、应用不能写”同时成立。为什么由触发器写：
  “谁改的”是冲突面板上给用户看的事实，任何能改草稿内容的路径都一定留下正确的人和时间。
- ``ai_candidate_data jsonb``：AI 给出的完整字段（增补 A.5、B.4），只随 INSERT 写入；
  手工草稿为 NULL。“你改过”= 当前值与它不同。

二、新表 ``app.split_prompts``（增补 C）：一段记录里识别出多位客户时的提示和用户的选择。

- **是日志，不是客户的子表**：``lead_id``、``run_id`` 是普通 ID，没有外键。最常见的拆分会删掉
  客户唯一的记录、连带删掉客户；有级联外键的话“拆分”的行会一起消失，误报率会被高估。
- ``mentions``：模型给的客户姓名和一句说明（显示用）。写入选择时由触发器清空，已决定的行
  不留个人数据；没决定的行在客户被删除时由服务层在同一事务里删除（DELETE 策略只允许删未决定的）。
- 选择只能写一次（NULL → ``not_multiple`` 或 ``split``），由触发器检查：语句只改 ``decision``，
  调用者能确认这位客户的待确认草稿，或是管理员；触发器写 ``decided_by``、``decided_at``。
- RLS（FORCE）：SELECT 本团队；INSERT 本团队、``created_by`` 是调用者、``decision`` 为 NULL；
  UPDATE 本团队，列级授权只有 ``decision``；DELETE 本团队且 ``decision IS NULL``。
- 部分索引 ``(team_id, lead_id) WHERE decision IS NULL``：读取和确认时只查未决定的。

不回填：新列对已有草稿保持 NULL（没有编辑人、没有 AI 原值，界面不标“你改过”），新表从空开始。

可重复执行：``IF NOT EXISTS`` 和 ``CREATE OR REPLACE``；策略和触发器先 ``DROP ... IF EXISTS``。
降级：删表、删三列，草稿触发器恢复 tb0003 的函数体（降级后应用退回 tb0008 的代码）。

迁移只导入 ``alembic.op``，不读取本文件以外的任何内容。推送后按字节冻结
（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0009"
down_revision = "tb0008"
branch_labels = None
depends_on = None

T = "team_id = (SELECT app.current_team_id())"
ME = "(SELECT app.current_user_id())"

#: 结构元测试的期望值（``tests/test_team_structure.py`` 合并进 tb0003 的矩阵）。
POLICY_MATRIX: dict[str, dict[str, tuple[str | None, str | None]]] = {
    "split_prompts": {
        "SELECT": (T, None),
        "INSERT": (
            None,
            f"{T} AND created_by = {ME} AND decision IS NULL "
            "AND decided_by IS NULL AND decided_at IS NULL",
        ),
        "UPDATE": (T, T),
        "DELETE": (f"{T} AND decision IS NULL", None),
    },
}
GRANT_MATRIX: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "split_prompts": (("SELECT", "INSERT", "DELETE"), ("decision",)),
}
SUPABASE_API_ROLES = ("anon", "authenticated", "service_role")

#: tb0003 的草稿触发器，只在编辑分支多两行赋值（标 ``-- tb0009``）。
GUARD_BODY = """
        DECLARE
            fk_set_null boolean;
            edited boolean;
        BEGIN
            -- 唯一的例外：删除触发记录时，外键动作只把两列从非空置为 NULL，其余列不变。
            -- app_runtime 对这两列没有 UPDATE 权限，所以只有外键动作能走到这里。
            fk_set_null := OLD.trigger_message_id IS NOT NULL
                AND NEW.trigger_message_id IS NULL AND NEW.trigger_message_kind IS NULL
                AND (to_jsonb(NEW) - 'trigger_message_id' - 'trigger_message_kind')
                    = (to_jsonb(OLD) - 'trigger_message_id' - 'trigger_message_kind');
            IF fk_set_null THEN
                IF OLD.status = 'pending' THEN
                    -- 兜底：没有触发记录的待确认草稿不能再被确认，由数据库直接替代。
                    NEW.status := 'superseded';
                END IF;
                RETURN NEW;
            END IF;
            IF OLD.status <> 'pending' THEN
                RAISE EXCEPTION 'DRAFT_STATE_CHANGED' USING ERRCODE = 'EA409';
            END IF;
            IF NEW.status = 'pending' AND OLD.status = 'pending' THEN
                NULL;
            ELSIF NEW.status NOT IN ('confirmed', 'superseded') THEN
                RAISE EXCEPTION 'DRAFT_STATE_CHANGED' USING ERRCODE = 'EA409';
            END IF;
            edited := NEW.candidate_data IS DISTINCT FROM OLD.candidate_data
                OR NEW.changed_fields IS DISTINCT FROM OLD.changed_fields
                OR NEW.revision IS DISTINCT FROM OLD.revision;
            IF (edited OR NEW.status = 'confirmed')
               AND NOT (OLD.confirmer_id = app.current_user_id() OR app.current_is_admin()) THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_CREATOR' USING ERRCODE = 'EA402';
            END IF;
            IF edited THEN
                NEW.updated_by := app.current_user_id();  -- tb0009
                NEW.updated_at := now();  -- tb0009
            END IF;
            IF NEW.status = 'confirmed' THEN
                NEW.confirmed_at := now();
            END IF;
            RETURN NEW;
        END
"""

#: tb0003 原样的函数体（降级时恢复）。
OLD_GUARD_BODY = GUARD_BODY.replace(
    """            IF edited THEN
                NEW.updated_by := app.current_user_id();  -- tb0009
                NEW.updated_at := now();  -- tb0009
            END IF;
""",
    "",
)

SPLIT_GUARD = """
        CREATE OR REPLACE FUNCTION app.split_prompts_guard() RETURNS trigger
        LANGUAGE plpgsql SET search_path = app, pg_temp
        AS $$
        BEGIN
            -- 选择只能写一次：NULL → not_multiple / split。
            IF OLD.decision IS NOT NULL OR NEW.decision IS NULL THEN
                RAISE EXCEPTION 'SPLIT_PROMPT_DECIDED' USING ERRCODE = 'EA409';
            END IF;
            -- 这条语句只能改 decision（应用也只有这一列的 UPDATE 权限，这里是第二道防线）。
            IF (to_jsonb(NEW) - 'decision') <> (to_jsonb(OLD) - 'decision') THEN
                RAISE EXCEPTION 'SPLIT_PROMPT_DECIDED' USING ERRCODE = 'EA409';
            END IF;
            -- 调用者能确认这位客户的待确认草稿，或是管理员（读草稿在调用者的 RLS 下）。
            IF NOT (app.current_is_admin() OR EXISTS (
                SELECT 1 FROM app.lead_drafts d
                WHERE d.team_id = OLD.team_id AND d.lead_id = OLD.lead_id
                  AND d.status = 'pending' AND d.confirmer_id = app.current_user_id()
            )) THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_CREATOR' USING ERRCODE = 'EA402';
            END IF;
            NEW.decided_by := app.current_user_id();
            NEW.decided_at := now();
            NEW.mentions := NULL;
            RETURN NEW;
        END
        $$
"""


def upgrade() -> None:
    # 一、草稿的三列。
    op.execute("ALTER TABLE app.lead_drafts ADD COLUMN IF NOT EXISTS updated_by uuid")
    op.execute("ALTER TABLE app.lead_drafts ADD COLUMN IF NOT EXISTS updated_at timestamptz")
    op.execute("ALTER TABLE app.lead_drafts ADD COLUMN IF NOT EXISTS ai_candidate_data jsonb")
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT IF EXISTS lead_drafts_updated_pair")
    op.execute(
        "ALTER TABLE app.lead_drafts ADD CONSTRAINT lead_drafts_updated_pair "
        "CHECK ((updated_by IS NULL) = (updated_at IS NULL))"
    )
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT IF EXISTS lead_drafts_ai_object")
    op.execute(
        "ALTER TABLE app.lead_drafts ADD CONSTRAINT lead_drafts_ai_object "
        "CHECK (ai_candidate_data IS NULL OR jsonb_typeof(ai_candidate_data) = 'object')"
    )
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT IF EXISTS lead_drafts_updated_by_fk")
    op.execute(
        "ALTER TABLE app.lead_drafts ADD CONSTRAINT lead_drafts_updated_by_fk "
        "FOREIGN KEY (team_id, updated_by) REFERENCES app.team_members(team_id, user_id)"
    )
    op.execute(
        "CREATE OR REPLACE FUNCTION app.lead_drafts_guard() RETURNS trigger "
        f"LANGUAGE plpgsql SET search_path = app, pg_temp AS $${GUARD_BODY}$$"
    )

    # 二、多位客户提示。
    op.execute("""
        CREATE TABLE IF NOT EXISTS app.split_prompts (
            id uuid PRIMARY KEY,
            team_id uuid NOT NULL REFERENCES app.teams(id) ON DELETE CASCADE,
            created_by uuid NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            lead_id uuid NOT NULL,
            run_id uuid NOT NULL,
            message_ids uuid[] NOT NULL CHECK (cardinality(message_ids) >= 1),
            mentions jsonb CHECK (mentions IS NULL OR jsonb_typeof(mentions) = 'array'),
            prompt_version text NOT NULL CHECK (length(prompt_version) BETWEEN 1 AND 100),
            decision text CHECK (decision IN ('not_multiple', 'split')),
            decided_by uuid,
            decided_at timestamptz,
            CHECK ((decision IS NULL) = (decided_by IS NULL)),
            CHECK ((decision IS NULL) = (decided_at IS NULL)),
            CHECK (decision IS NULL OR mentions IS NULL),
            UNIQUE (team_id, id),
            UNIQUE (team_id, run_id),
            FOREIGN KEY (team_id, created_by) REFERENCES app.team_members(team_id, user_id),
            FOREIGN KEY (team_id, decided_by) REFERENCES app.team_members(team_id, user_id)
        )
    """)
    op.execute("""
        CREATE INDEX IF NOT EXISTS split_prompts_open
            ON app.split_prompts(team_id, lead_id) WHERE decision IS NULL
    """)
    op.execute("ALTER TABLE app.split_prompts ENABLE ROW LEVEL SECURITY")
    op.execute("ALTER TABLE app.split_prompts FORCE ROW LEVEL SECURITY")
    for table, commands in POLICY_MATRIX.items():
        for command, (using, check) in commands.items():
            name = f"{table}_{command.lower()}"
            clauses = (f" USING ({using})" if using else "") + (
                f" WITH CHECK ({check})" if check else ""
            )
            op.execute(f"DROP POLICY IF EXISTS {name} ON app.{table}")
            op.execute(
                f"CREATE POLICY {name} ON app.{table} FOR {command} TO app_runtime{clauses}"
            )
    roles = ",".join(f"'{role}'" for role in SUPABASE_API_ROLES)
    for table, (commands, update_columns) in GRANT_MATRIX.items():
        op.execute(f"REVOKE ALL ON app.{table} FROM PUBLIC")
        op.execute(f"""
            DO $$ DECLARE r text; BEGIN
                FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ({roles}) LOOP
                    EXECUTE format('REVOKE ALL ON app.{table} FROM %I', r);
                END LOOP;
            END $$
        """)
        op.execute(f"GRANT {', '.join(commands)} ON app.{table} TO app_runtime")
        op.execute(f"GRANT UPDATE ({', '.join(update_columns)}) ON app.{table} TO app_runtime")
    op.execute(SPLIT_GUARD)
    op.execute("DROP TRIGGER IF EXISTS split_prompts_guard ON app.split_prompts")
    op.execute("""
        CREATE TRIGGER split_prompts_guard BEFORE UPDATE ON app.split_prompts
        FOR EACH ROW EXECUTE FUNCTION app.split_prompts_guard()
    """)
    # 触发器函数不能被直接调用；仍按“函数默认不对 PUBLIC 开放”的规则撤销。
    op.execute("REVOKE ALL ON FUNCTION app.split_prompts_guard() FROM PUBLIC")


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS app.split_prompts")
    op.execute("DROP FUNCTION IF EXISTS app.split_prompts_guard()")
    op.execute(
        "CREATE OR REPLACE FUNCTION app.lead_drafts_guard() RETURNS trigger "
        f"LANGUAGE plpgsql SET search_path = app, pg_temp AS $${OLD_GUARD_BODY}$$"
    )
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT IF EXISTS lead_drafts_updated_by_fk")
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT IF EXISTS lead_drafts_ai_object")
    op.execute("ALTER TABLE app.lead_drafts DROP CONSTRAINT IF EXISTS lead_drafts_updated_pair")
    op.execute("ALTER TABLE app.lead_drafts DROP COLUMN IF EXISTS ai_candidate_data")
    op.execute("ALTER TABLE app.lead_drafts DROP COLUMN IF EXISTS updated_at")
    op.execute("ALTER TABLE app.lead_drafts DROP COLUMN IF EXISTS updated_by")

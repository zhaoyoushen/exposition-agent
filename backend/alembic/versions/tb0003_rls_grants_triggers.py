"""团队基线 3/3：业务表 FORCE RLS、逐表逐命令授权矩阵、草稿和客户触发器（ADR 0014 第 4、6 节）。

``POLICY_MATRIX`` 和 ``GRANT_MATRIX`` 同时是结构元测试的期望值
（``tests/test_team_structure.py``）：测试从 pg_catalog 读出实际的策略和授权，断言完全一致。
修改这里而不改测试（或反之）时 CI 失败。

记号（与 ADR 第 4 节一致）：
- ``T``：``team_id = (SELECT app.current_team_id())``
- ``ME``：``(SELECT app.current_user_id())``
- ``ADMIN``：``(SELECT app.current_is_admin())``

函数用 ``(SELECT ...)`` 包起来，PostgreSQL 把它规划为 InitPlan，每条语句只求值一次；
``is_removed_member(notes_holder_id)`` 依赖行数据，只能逐行求值，只出现在管理员相关分支。
"""

from alembic import op

revision = "tb0003"
down_revision = "tb0002"
branch_labels = None
depends_on = None

T = "team_id = (SELECT app.current_team_id())"
ME = "(SELECT app.current_user_id())"
ADMIN = "(SELECT app.current_is_admin())"
REMOVED_HOLDER = "app.is_removed_member(notes_holder_id)"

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

# 表 → 命令 → (USING, WITH CHECK)。None 表示该子句不存在。
NOTES_VISIBLE = (
    f"(conversation_kind = 'lead' OR notes_holder_id = {ME} "
    f"OR ({ADMIN} AND resolution IS DISTINCT FROM 'customer' AND {REMOVED_HOLDER}))"
)
POLICY_MATRIX: dict[str, dict[str, tuple[str | None, str | None]]] = {
    "exhibitions": {
        "SELECT": (T, None),
        "INSERT": (None, f"{T} AND created_by = {ME}"),
        "UPDATE": (f"{T} AND (created_by = {ME} OR {ADMIN})", T),
    },
    "member_preferences": {
        "SELECT": (f"{T} AND user_id = {ME}", None),
        "INSERT": (None, f"{T} AND user_id = {ME}"),
        "UPDATE": (f"{T} AND user_id = {ME}", f"{T} AND user_id = {ME}"),
    },
    "leads": {
        "SELECT": (T, None),
        # 确认相关列只能经 UPDATE 触发器写入；INSERT 不触发 BEFORE UPDATE，
        # 所以新客户必须是空白状态（架构复核修复 2）。
        "INSERT": (
            None,
            f"{T} AND created_by = {ME} AND confirmed_data IS NULL AND version = 0 "
            "AND confirmed_by IS NULL AND confirmed_at IS NULL AND confirmed_draft_id IS NULL",
        ),
        "UPDATE": (T, T),
        "DELETE": (f"{T} AND (created_by = {ME} OR {ADMIN})", None),
    },
    "conversations": {
        "SELECT": (
            f"{T} AND (kind = 'lead' OR notes_holder_id = {ME} "
            f"OR (kind = 'notes' AND {ADMIN} AND {REMOVED_HOLDER}))",
            None,
        ),
        "INSERT": (
            None,
            f"{T} AND created_by = {ME} AND (kind = 'lead' OR notes_holder_id = {ME})",
        ),
        "UPDATE": (
            f"{T} AND (kind = 'lead' OR notes_holder_id = {ME})",
            f"{T} AND (kind = 'lead' OR notes_holder_id = {ME})",
        ),
    },
    "messages": {
        "SELECT": (f"{T} AND {NOTES_VISIBLE}", None),
        # EXISTS 在调用者自己的 RLS 下执行：别人的随手记会话不可见，所以写不进去。
        "INSERT": (
            None,
            f"{T} AND (created_by = {ME} OR ({ADMIN} AND app.was_removed_member(created_by))) "
            f"AND (conversation_kind = 'lead' OR notes_holder_id = {ME}) "
            "AND EXISTS (SELECT 1 FROM app.conversations c "
            "WHERE c.team_id = messages.team_id AND c.id = messages.conversation_id)",
        ),
        "UPDATE": (
            f"{T} AND conversation_kind = 'notes' AND (notes_holder_id = {ME} "
            f"OR ({ADMIN} AND resolution IS DISTINCT FROM 'customer' AND {REMOVED_HOLDER}))",
            f"{T} AND conversation_kind = 'notes' AND notes_holder_id = {ME}",
        ),
        "DELETE": (
            f"{T} AND ((conversation_kind = 'notes' AND notes_holder_id = {ME}) "
            f"OR (conversation_kind = 'lead' AND (created_by = {ME} OR {ADMIN})))",
            None,
        ),
    },
    "lead_drafts": {
        "SELECT": (T, None),
        # 新草稿只能是 pending（状态机触发器只管 UPDATE）；手工草稿（没有触发记录）只能由
        # 客户创建人或管理员发起，确认人就是发起人（Q1、Q2）。
        "INSERT": (
            None,
            f"{T} AND created_by = {ME} AND status = 'pending' AND confirmed_at IS NULL "
            "AND (trigger_message_id IS NOT NULL "
            f"OR (confirmer_id = {ME} AND EXISTS (SELECT 1 FROM app.leads l "
            "WHERE l.team_id = lead_drafts.team_id AND l.id = lead_drafts.lead_id "
            f"AND (l.created_by = {ME} OR {ADMIN}))))",
        ),
        "UPDATE": (T, T),
    },
    "processing_runs": {
        "SELECT": (T, None),
        "INSERT": (None, f"{T} AND created_by = {ME}"),
        "UPDATE": (T, T),
    },
    "conversation_summaries": {
        "SELECT": (T, None),
        "INSERT": (None, f"{T} AND updated_by = {ME}"),
        "UPDATE": (T, f"{T} AND updated_by = {ME}"),
        "DELETE": (T, None),
    },
    "sync_receipts": {
        "SELECT": (f"user_id = {ME}", None),
        "INSERT": (None, f"user_id = {ME}"),
    },
}

# 表 → (表级权限, UPDATE 可授权列)。UPDATE 只授列级，归属列不在其中，改它们直接报权限错误。
# processing_runs 比 ADR 矩阵多 model_id：现有 finish_run 会写入供应商实际返回的模型 ID
# （OpenRouter 可能路由到别的模型），见 PR 说明。
GRANT_MATRIX: dict[str, tuple[tuple[str, ...], tuple[str, ...]]] = {
    "exhibitions": (
        ("SELECT", "INSERT"),
        ("name", "timezone", "start_date", "end_date", "default_owner_name", "updated_at"),
    ),
    "member_preferences": (("SELECT", "INSERT"), ("last_exhibition_id", "updated_at")),
    "leads": (
        ("SELECT", "INSERT", "DELETE"),
        ("confirmed_data", "version", "confirmed_draft_id", "updated_at"),
    ),
    # 只为 SELECT ... FOR UPDATE 锁授权一列：PostgreSQL 要求至少一列 UPDATE 权限。
    "conversations": (("SELECT", "INSERT"), ("updated_at",)),
    "messages": (
        ("SELECT", "INSERT", "DELETE"),
        ("resolution", "routed_message_id", "conversation_id", "notes_holder_id", "sequence"),
    ),
    # 不含 trigger_message_id/trigger_message_kind：草稿触发器的外键置空例外依赖这一点。
    "lead_drafts": (
        ("SELECT", "INSERT"),
        ("candidate_data", "changed_fields", "revision", "status"),
    ),
    "processing_runs": (
        ("SELECT", "INSERT"),
        (
            "status",
            "draft_id",
            "error_code",
            "token_usage",
            "calls",
            "latency_ms",
            "finished_at",
            "context_snapshot",
            "started_at",
            "model_id",
        ),
    ),
    "conversation_summaries": (
        ("SELECT", "INSERT", "DELETE"),
        (
            "content",
            "through_sequence",
            "through_message_id",
            "version",
            "model_id",
            "prompt_version",
            "token_usage",
            "updated_at",
            "updated_by",
        ),
    ),
    "sync_receipts": (("SELECT", "INSERT"), ()),
}

SUPABASE_API_ROLES = ("anon", "authenticated", "service_role")


def create_policies() -> None:
    for table in BUSINESS_TABLES:
        op.execute(f"ALTER TABLE app.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE app.{table} FORCE ROW LEVEL SECURITY")
        for command, (using, check) in POLICY_MATRIX[table].items():
            clauses = (f" USING ({using})" if using else "") + (
                f" WITH CHECK ({check})" if check else ""
            )
            op.execute(
                f"CREATE POLICY {table}_{command.lower()} ON app.{table} "
                f"FOR {command} TO app_runtime{clauses}"
            )


def revoke_api_roles(object_sql: str) -> None:
    """对存在的 Supabase API 角色撤销权限（与 tb0001 的同名函数相同；迁移文件之间不互相导入）。"""
    roles = ",".join(f"'{role}'" for role in SUPABASE_API_ROLES)
    op.execute(f"""
        DO $$ DECLARE r text; BEGIN
            FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ({roles}) LOOP
                EXECUTE format('REVOKE ALL ON {object_sql} FROM %I', r);
            END LOOP;
        END $$
    """)


def lock_public_default_privileges() -> None:
    """以后由迁移角色在 public 中新建的表、序列、函数，不再自动授予 Supabase API 角色。

    Supabase 给 ``FOR ROLE postgres IN SCHEMA public`` 预置了默认权限：anon、authenticated、
    service_role 对新表 arwdDxtm、对新序列 rwU、对新函数 EXECUTE，于是经 Data API 直接可用。
    这里撤销本迁移角色（当前用户）的这些默认权限；函数另撤销 PUBLIC 的 EXECUTE。
    只影响此后新建的对象，已有对象由上面的显式 REVOKE 处理。
    """
    roles = ",".join(f"'{role}'" for role in SUPABASE_API_ROLES)
    op.execute(f"""
        DO $$ DECLARE r text; BEGIN
            FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ({roles}) LOOP
                EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public
                                REVOKE ALL ON TABLES FROM %I', r);
                EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public
                                REVOKE ALL ON SEQUENCES FROM %I', r);
                EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public
                                REVOKE ALL ON FUNCTIONS FROM %I', r);
            END LOOP;
        END $$
    """)
    op.execute("ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC")


def grant_tables() -> None:
    for table in BUSINESS_TABLES:
        op.execute(f"REVOKE ALL ON app.{table} FROM PUBLIC")
        revoke_api_roles(f"app.{table}")
        commands, update_columns = GRANT_MATRIX[table]
        op.execute(f"GRANT {', '.join(commands)} ON app.{table} TO app_runtime")
        if update_columns:
            op.execute(f"GRANT UPDATE ({', '.join(update_columns)}) ON app.{table} TO app_runtime")


def create_triggers() -> None:
    # 草稿状态机与编辑/确认权限。INVOKER 函数：在调用者的身份和 RLS 下执行。
    op.execute("""
        CREATE FUNCTION app.lead_drafts_guard() RETURNS trigger
        LANGUAGE plpgsql SET search_path = app, pg_temp
        AS $$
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
            IF NEW.status = 'confirmed' THEN
                NEW.confirmed_at := now();
            END IF;
            RETURN NEW;
        END
        $$
    """)
    op.execute("""
        CREATE TRIGGER lead_drafts_guard BEFORE UPDATE ON app.lead_drafts
        FOR EACH ROW EXECUTE FUNCTION app.lead_drafts_guard()
    """)
    # 客户确认：五列任一变化时，必须指向本事务内刚确认、确认人有权限、内容逐字相同的草稿。
    # 触发器在调用者的 RLS 下读取 lead_drafts（不是 SECURITY DEFINER）。
    op.execute("""
        CREATE FUNCTION app.leads_confirm_guard() RETURNS trigger
        LANGUAGE plpgsql SET search_path = app, pg_temp
        AS $$
        DECLARE d app.lead_drafts%ROWTYPE;
        BEGIN
            IF (NEW.version, NEW.confirmed_data, NEW.confirmed_by, NEW.confirmed_at,
                NEW.confirmed_draft_id)
               IS NOT DISTINCT FROM
               (OLD.version, OLD.confirmed_data, OLD.confirmed_by, OLD.confirmed_at,
                OLD.confirmed_draft_id) THEN
                RETURN NEW;
            END IF;
            IF NEW.version <> OLD.version + 1 THEN
                RAISE EXCEPTION 'CONFIRMATION_INVALID' USING ERRCODE = 'EA409';
            END IF;
            IF NEW.confirmed_by IS DISTINCT FROM OLD.confirmed_by
               OR NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at THEN
                RAISE EXCEPTION 'CONFIRMATION_INVALID' USING ERRCODE = 'EA409';
            END IF;
            SELECT * INTO d FROM app.lead_drafts ld
            WHERE ld.team_id = NEW.team_id AND ld.id = NEW.confirmed_draft_id
              AND ld.lead_id = NEW.id AND ld.status = 'confirmed' AND ld.confirmed_at = now();
            IF NOT FOUND THEN
                RAISE EXCEPTION 'CONFIRMATION_INVALID' USING ERRCODE = 'EA409';
            END IF;
            IF NOT (d.confirmer_id = app.current_user_id() OR app.current_is_admin()) THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_CREATOR' USING ERRCODE = 'EA402';
            END IF;
            IF NEW.confirmed_data IS DISTINCT FROM d.candidate_data THEN
                RAISE EXCEPTION 'CONFIRMATION_INVALID' USING ERRCODE = 'EA409';
            END IF;
            NEW.confirmed_by := app.current_user_id();
            NEW.confirmed_at := now();
            RETURN NEW;
        END
        $$
    """)
    op.execute("""
        CREATE TRIGGER leads_confirm_guard BEFORE UPDATE ON app.leads
        FOR EACH ROW EXECUTE FUNCTION app.leads_confirm_guard()
    """)
    # 触发器函数不能被直接调用；仍按“函数默认不对 PUBLIC 开放”的规则撤销。
    for function in ("lead_drafts_guard()", "leads_confirm_guard()"):
        op.execute(f"REVOKE ALL ON FUNCTION app.{function} FROM PUBLIC")


def upgrade() -> None:
    create_policies()
    grant_tables()
    create_triggers()
    # API 的启动自检和 /ready 要核对数据库 revision 等于代码期望的 head（防止旧结构看起来健康）。
    # alembic 在执行第一个迁移前已建好 public.alembic_version；只读权限，不含任何业务数据。
    # 这是 app_runtime 在 app schema 之外唯一的授权（结构元测试断言）。
    op.execute("GRANT SELECT ON public.alembic_version TO app_runtime")
    # Supabase 对 public schema 的默认权限让 anon/authenticated 经 Data API（/rest/v1）可读可写
    # 这张表（实测 GET、PATCH 都是 200）。改写它会让每个新连接的 revision 检查失败、全部业务
    # 接口 503，所以撤销 PUBLIC 和全部 API 角色的权限。
    op.execute("REVOKE ALL ON public.alembic_version FROM PUBLIC")
    revoke_api_roles("public.alembic_version")
    lock_public_default_privileges()


def downgrade() -> None:
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM app.exhibitions) THEN
            RAISE EXCEPTION 'Business data exists; refusing to drop its protections';
        END IF; END $$""")
    op.execute("REVOKE SELECT ON public.alembic_version FROM app_runtime")
    op.execute("DROP TRIGGER leads_confirm_guard ON app.leads")
    op.execute("DROP TRIGGER lead_drafts_guard ON app.lead_drafts")
    op.execute("DROP FUNCTION app.leads_confirm_guard()")
    op.execute("DROP FUNCTION app.lead_drafts_guard()")
    for table in BUSINESS_TABLES:
        op.execute(f"REVOKE ALL ON app.{table} FROM app_runtime")
        for command in POLICY_MATRIX[table]:
            op.execute(f"DROP POLICY {table}_{command.lower()} ON app.{table}")
        op.execute(f"ALTER TABLE app.{table} NO FORCE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE app.{table} DISABLE ROW LEVEL SECURITY")

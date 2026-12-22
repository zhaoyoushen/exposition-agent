"""团队基线 1/3：schema、身份表和身份类 SECURITY DEFINER 函数（ADR 0014 第 1、2、7、8 节）。

身份表（teams、team_members、team_invites、profiles）只 ENABLE RLS、不 FORCE：
- ``app_runtime`` 只有 SELECT，并受下面的策略约束；
- 写入一律经 SECURITY DEFINER 函数，函数 owner 与表 owner 相同（执行迁移的角色），
  因为表没有 FORCE，owner 身份的函数可以绕过策略读写，但只在函数体限定的范围内。

.NET 类比：SECURITY DEFINER 接近 SQL Server 存储过程的 ``EXECUTE AS OWNER``；
区别是 PostgreSQL 的 RLS 策略是挂在表上的表达式，而 FORCE 会让表 owner 也受约束。

自定义 SQLSTATE（仓储层据此映射 HTTP 状态，见 ``shared/infrastructure/db_errors.py``）：
- ``EA401`` 需要管理员；``EA402`` 需要创建人或管理员；``EA403`` 没有有效团队；
- ``EA404`` 邀请或成员不存在（不区分原因）；``EA409`` 状态冲突，消息正文是错误码。

revision 使用前缀 ``tb``（第二版团队基线）：PR #9 审查期间基线迁移被直接修改过
（QA EA-QA-06 的外键和 CHECK），用旧 id ``t0001``–``t0003`` 建过的库结构不同。换新 id 后，
停在 ``t0003``、``0009`` 等任何不在当前链上的 revision 的库，``alembic upgrade head`` 都会由
``alembic/env.py`` 明确报错并提示运行 ``scripts/reset-app-schema.py``，不会被误当成已是最新。
"""

from alembic import op

revision = "tb0001"
down_revision = None
branch_labels = None
depends_on = None

IDENTITY_TABLES = ("teams", "team_members", "team_invites", "profiles")
# Supabase 预置的 API 角色；app schema 不通过 Data API 暴露，显式撤销以防默认权限。
SUPABASE_API_ROLES = ("anon", "authenticated", "service_role")

# 第 7 节白名单中的 SECURITY DEFINER 函数及其参数签名；结构元测试断言与此一致。
DEFINER_FUNCTIONS = (
    "current_team_id()",
    "current_is_admin()",
    "is_removed_member(uuid)",
    "was_removed_member(uuid)",
    "load_actor()",
    "load_actor_for_team_change(uuid)",
    "team_member_names()",
    "ensure_team()",
    "update_team_settings(text, text, text, text)",
    "upsert_my_profile(text, text)",
    "create_invite(bytea)",
    "revoke_invite()",
    "accept_invite_prepare(bytea)",
    "accept_invite_commit(bytea, boolean)",
    "set_member_role(uuid, text)",
    "remove_member(uuid)",
)

# 所有 definer 函数共用的安全选项：固定 search_path，防止调用方用同名对象劫持解析。
DEFINER = "SECURITY DEFINER SET search_path = app, pg_temp"


def revoke_api_roles(object_sql: str) -> None:
    """对存在的 Supabase API 角色撤销权限；纯 PostgreSQL 环境里这些角色可能不存在。"""
    roles = ",".join(f"'{role}'" for role in SUPABASE_API_ROLES)
    op.execute(f"""
        DO $$ DECLARE r text; BEGIN
            FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ({roles}) LOOP
                EXECUTE format('REVOKE ALL ON {object_sql} FROM %I', r);
            END LOOP;
        END $$
    """)


def create_tables() -> None:
    op.execute("""
        CREATE TABLE app.teams (
            id uuid PRIMARY KEY,
            name varchar(120) NOT NULL CHECK (length(trim(name)) > 0),
            company_name varchar(200) NOT NULL DEFAULT '',
            company_background text NOT NULL DEFAULT '',
            product_glossary text NOT NULL DEFAULT '',
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now()
        )
    """)
    # 移除用软删除：业务行的 (team_id, created_by) 外键指向成员行，历史录入人才能保留。
    # auth.users 用 RESTRICT：删账号会明确报错，不会级联删掉团队数据。
    op.execute("""
        CREATE TABLE app.team_members (
            team_id uuid NOT NULL REFERENCES app.teams(id) ON DELETE CASCADE,
            user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
            role text NOT NULL CHECK (role IN ('admin', 'member')),
            membership_epoch uuid NOT NULL,
            joined_at timestamptz NOT NULL DEFAULT now(),
            removed_at timestamptz,
            removed_by uuid,
            removal_count integer NOT NULL DEFAULT 0 CHECK (removal_count >= 0),
            PRIMARY KEY (team_id, user_id)
        )
    """)
    # 一人一团队由数据库保证；也是 current_team_id() 查找走的索引。
    op.execute("""
        CREATE UNIQUE INDEX one_active_team_per_user
            ON app.team_members(user_id) WHERE removed_at IS NULL
    """)
    op.execute("""
        CREATE TABLE app.team_invites (
            id uuid PRIMARY KEY,
            team_id uuid NOT NULL REFERENCES app.teams(id) ON DELETE CASCADE,
            token_sha256 bytea NOT NULL UNIQUE CHECK (length(token_sha256) = 32),
            created_by uuid NOT NULL,
            created_at timestamptz NOT NULL DEFAULT now(),
            expires_at timestamptz NOT NULL,
            revoked_at timestamptz,
            FOREIGN KEY (team_id, created_by) REFERENCES app.team_members(team_id, user_id)
        )
    """)
    op.execute("""
        CREATE UNIQUE INDEX one_open_invite_per_team
            ON app.team_invites(team_id) WHERE revoked_at IS NULL
    """)
    op.execute("""
        CREATE TABLE app.profiles (
            user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
            name varchar(120) NOT NULL DEFAULT '',
            email_signature text NOT NULL DEFAULT '',
            updated_at timestamptz NOT NULL DEFAULT now()
        )
    """)


def create_helper_functions() -> None:
    # 普通（INVOKER）函数：只读 GUC，不需要特权。
    op.execute("""
        CREATE FUNCTION app.current_user_id() RETURNS uuid
        LANGUAGE sql STABLE
        AS $$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$
    """)
    # 内部帮助函数（INVOKER，不授予 app_runtime）：只在 definer 函数体内调用，
    # 此时以函数 owner 身份执行，可以读 auth.users。不在白名单内，因为它不是 definer。
    op.execute("""
        CREATE FUNCTION app._display_name(uid uuid) RETURNS text
        LANGUAGE sql STABLE SET search_path = app, pg_temp
        AS $$
            SELECT coalesce(
                nullif(trim(p.name), ''),
                nullif(split_part(u.email, '@', 1), ''),
                '成员'
            )
            FROM auth.users u LEFT JOIN app.profiles p ON p.user_id = u.id
            WHERE u.id = uid
        $$
    """)
    op.execute(f"""
        CREATE FUNCTION app.current_team_id() RETURNS uuid
        LANGUAGE sql STABLE {DEFINER}
        AS $$
            SELECT m.team_id FROM app.team_members m
            WHERE m.user_id = app.current_user_id() AND m.removed_at IS NULL
        $$
    """)
    op.execute(f"""
        CREATE FUNCTION app.current_is_admin() RETURNS boolean
        LANGUAGE sql STABLE {DEFINER}
        AS $$
            SELECT EXISTS (
                SELECT 1 FROM app.team_members m
                WHERE m.user_id = app.current_user_id()
                  AND m.removed_at IS NULL AND m.role = 'admin'
            )
        $$
    """)
    op.execute(f"""
        CREATE FUNCTION app.is_removed_member(uid uuid) RETURNS boolean
        LANGUAGE sql STABLE {DEFINER}
        AS $$
            SELECT EXISTS (
                SELECT 1 FROM app.team_members m
                WHERE m.team_id = app.current_team_id()
                  AND m.user_id = uid AND m.removed_at IS NOT NULL
            )
        $$
    """)
    op.execute(f"""
        CREATE FUNCTION app.was_removed_member(uid uuid) RETURNS boolean
        LANGUAGE sql STABLE {DEFINER}
        AS $$
            SELECT EXISTS (
                SELECT 1 FROM app.team_members m
                WHERE m.team_id = app.current_team_id()
                  AND m.user_id = uid AND m.removal_count > 0
            )
        $$
    """)


ACTOR_COLUMNS = (
    "status text, user_id uuid, team_id uuid, role text, membership_epoch uuid, display_name text"
)


def create_actor_functions() -> None:
    # load_actor：普通业务事务的唯一入口。FOR SHARE 与 remove_member 的 FOR UPDATE 互斥，
    # 让“上传”和“移除”串行；外键检查只加 FOR KEY SHARE，挡不住只改 removed_at 的移除。
    op.execute(f"""
        CREATE FUNCTION app.load_actor() RETURNS TABLE({ACTOR_COLUMNS})
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        #variable_conflict use_column
        DECLARE
            me uuid := app.current_user_id();
            m app.team_members%ROWTYPE;
        BEGIN
            IF me IS NULL THEN
                RETURN QUERY SELECT 'none'::text, NULL::uuid, NULL::uuid, NULL::text,
                                    NULL::uuid, NULL::text;
                RETURN;
            END IF;
            SELECT * INTO m FROM app.team_members tm
            WHERE tm.user_id = me AND tm.removed_at IS NULL
            FOR SHARE;
            IF NOT FOUND THEN
                -- 再查一次：切换团队的事务刚提交时，第一次可能等到旧行被删、看不到新行；
                -- 新语句取新快照，避免返回误报的 removed（403）。
                SELECT * INTO m FROM app.team_members tm
                WHERE tm.user_id = me AND tm.removed_at IS NULL
                FOR SHARE;
            END IF;
            IF FOUND THEN
                RETURN QUERY SELECT 'active'::text, me, m.team_id, m.role,
                                    m.membership_epoch, app._display_name(me);
            ELSIF EXISTS (SELECT 1 FROM app.team_members tm WHERE tm.user_id = me) THEN
                RETURN QUERY SELECT 'removed'::text, me, NULL::uuid, NULL::text,
                                    NULL::uuid, NULL::text;
            ELSE
                RETURN QUERY SELECT 'none'::text, me, NULL::uuid, NULL::text,
                                    NULL::uuid, NULL::text;
            END IF;
        END
        $$
    """)
    # load_actor_for_team_change：成员关系变更事务的入口，固定加锁顺序
    # “团队行（按 id，FOR NO KEY UPDATE）→ 自己的成员行（FOR UPDATE）”，再核对团队未变。
    # FOR NO KEY UPDATE 与业务插入外键检查的 FOR KEY SHARE 不冲突，避免与上传事务成环。
    # 变更函数内部会再次调用本函数：同一事务重复加已持有的锁是空操作，保证顺序不依赖调用方。
    op.execute(f"""
        CREATE FUNCTION app.load_actor_for_team_change(target_team_id uuid)
        RETURNS TABLE({ACTOR_COLUMNS})
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        #variable_conflict use_column
        DECLARE
            me uuid := app.current_user_id();
            current_team uuid;
            m app.team_members%ROWTYPE;
        BEGIN
            IF me IS NULL THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            SELECT tm.team_id INTO current_team FROM app.team_members tm
            WHERE tm.user_id = me AND tm.removed_at IS NULL;
            PERFORM 1 FROM app.teams t
            WHERE t.id = current_team OR t.id = target_team_id
            ORDER BY t.id
            FOR NO KEY UPDATE;
            SELECT * INTO m FROM app.team_members tm
            WHERE tm.user_id = me AND tm.removed_at IS NULL
            FOR UPDATE;
            -- 例外：等锁期间刚加入的正是目标团队（双击“接受邀请”），目标团队行已被本事务锁住，
            -- 按 ADR 测试计划第 18 项视为幂等成功（prepare 随后返回 same）。
            IF m.team_id IS DISTINCT FROM current_team
               AND (target_team_id IS NULL OR m.team_id IS DISTINCT FROM target_team_id) THEN
                RAISE EXCEPTION 'TEAM_CHANGED' USING ERRCODE = 'EA409';
            END IF;
            IF m.team_id IS NOT NULL THEN
                RETURN QUERY SELECT 'active'::text, me, m.team_id, m.role,
                                    m.membership_epoch, app._display_name(me);
            ELSIF EXISTS (SELECT 1 FROM app.team_members tm WHERE tm.user_id = me) THEN
                RETURN QUERY SELECT 'removed'::text, me, NULL::uuid, NULL::text,
                                    NULL::uuid, NULL::text;
            ELSE
                RETURN QUERY SELECT 'none'::text, me, NULL::uuid, NULL::text,
                                    NULL::uuid, NULL::text;
            END IF;
        END
        $$
    """)
    # 录入人显示名（Q12）：当前团队全部成员，包括已移除的；只读身份表和 auth.users。
    op.execute(f"""
        CREATE FUNCTION app.team_member_names()
        RETURNS TABLE(user_id uuid, display_name text, role text, removed_at timestamptz)
        LANGUAGE sql STABLE {DEFINER}
        AS $$
            SELECT m.user_id, app._display_name(m.user_id), m.role, m.removed_at
            FROM app.team_members m
            WHERE m.team_id = app.current_team_id()
            ORDER BY m.joined_at, m.user_id
        $$
    """)


def create_team_functions() -> None:
    # ensure_team（Q6）：没有有效团队时新建个人团队并成为管理员。并发时由
    # one_active_team_per_user 兜底：后到者在唯一索引上等待先到者提交，然后读取已有团队。
    op.execute(f"""
        CREATE FUNCTION app.ensure_team() RETURNS uuid
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE
            me uuid := app.current_user_id();
            tid uuid;
            label text;
        BEGIN
            IF me IS NULL THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            INSERT INTO app.profiles(user_id) VALUES (me) ON CONFLICT (user_id) DO NOTHING;
            SELECT tm.team_id INTO tid FROM app.team_members tm
            WHERE tm.user_id = me AND tm.removed_at IS NULL;
            IF FOUND THEN
                RETURN tid;
            END IF;
            label := left(coalesce(app._display_name(me), '我'), 100) || '的团队';
            BEGIN
                tid := gen_random_uuid();
                INSERT INTO app.teams(id, name) VALUES (tid, label);
                INSERT INTO app.team_members(team_id, user_id, role, membership_epoch)
                VALUES (tid, me, 'admin', gen_random_uuid());
            EXCEPTION WHEN unique_violation THEN
                SELECT tm.team_id INTO tid FROM app.team_members tm
                WHERE tm.user_id = me AND tm.removed_at IS NULL;
            END;
            RETURN tid;
        END
        $$
    """)
    # 团队设置（Q5）：只有管理员；参数为 NULL 表示该项不变（区别于设置为空字符串）。
    op.execute(f"""
        CREATE FUNCTION app.update_team_settings(
            p_name text, p_company_name text, p_company_background text, p_product_glossary text
        ) RETURNS void
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE a record;
        BEGIN
            SELECT * INTO a FROM app.load_actor_for_team_change(NULL);
            IF a.status <> 'active' THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            IF a.role <> 'admin' THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_ADMIN' USING ERRCODE = 'EA401';
            END IF;
            UPDATE app.teams SET
                name = coalesce(p_name, name),
                company_name = coalesce(p_company_name, company_name),
                company_background = coalesce(p_company_background, company_background),
                product_glossary = coalesce(p_product_glossary, product_glossary),
                updated_at = now()
            WHERE id = a.team_id;
        END
        $$
    """)
    # 个人资料：任何已登录用户只能改自己的行；NULL 表示该项不变。
    op.execute(f"""
        CREATE FUNCTION app.upsert_my_profile(p_name text, p_email_signature text)
        RETURNS void
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE me uuid := app.current_user_id();
        BEGIN
            IF me IS NULL THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            INSERT INTO app.profiles AS p (user_id, name, email_signature)
            VALUES (me, coalesce(p_name, ''), coalesce(p_email_signature, ''))
            ON CONFLICT (user_id) DO UPDATE SET
                name = coalesce(p_name, p.name),
                email_signature = coalesce(p_email_signature, p.email_signature),
                updated_at = now();
        END
        $$
    """)


def create_membership_functions() -> None:
    # 邀请链接（Q8）：同一事务先撤销旧链接再插入新链接；只存令牌的 SHA-256。
    op.execute(f"""
        CREATE FUNCTION app.create_invite(p_token_sha256 bytea)
        RETURNS TABLE(id uuid, expires_at timestamptz)
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        #variable_conflict use_column
        DECLARE a record; new_id uuid := gen_random_uuid(); expiry timestamptz;
        BEGIN
            SELECT * INTO a FROM app.load_actor_for_team_change(NULL);
            IF a.status <> 'active' THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            IF a.role <> 'admin' THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_ADMIN' USING ERRCODE = 'EA401';
            END IF;
            UPDATE app.team_invites i SET revoked_at = now()
            WHERE i.team_id = a.team_id AND i.revoked_at IS NULL;
            expiry := now() + interval '7 days';
            INSERT INTO app.team_invites(id, team_id, token_sha256, created_by, expires_at)
            VALUES (new_id, a.team_id, p_token_sha256, a.user_id, expiry);
            RETURN QUERY SELECT new_id, expiry;
        END
        $$
    """)
    op.execute(f"""
        CREATE FUNCTION app.revoke_invite() RETURNS boolean
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE a record;
        BEGIN
            SELECT * INTO a FROM app.load_actor_for_team_change(NULL);
            IF a.status <> 'active' THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            IF a.role <> 'admin' THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_ADMIN' USING ERRCODE = 'EA401';
            END IF;
            UPDATE app.team_invites i SET revoked_at = now()
            WHERE i.team_id = a.team_id AND i.revoked_at IS NULL;
            RETURN FOUND;
        END
        $$
    """)
    # 接受邀请第一步：校验令牌并加锁（令牌决定目标团队，所以加锁在函数内完成），
    # 返回 current 与 target_row 两个独立维度；服务层随后在锁内检查业务数据。
    op.execute(f"""
        CREATE FUNCTION app.accept_invite_prepare(p_token_sha256 bytea)
        RETURNS TABLE(team_id uuid, current_state text, current_reason text, target_row text)
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        #variable_conflict use_column
        DECLARE target uuid; a record; others integer; row_state text;
        BEGIN
            SELECT i.team_id INTO target FROM app.team_invites i
            WHERE i.token_sha256 = p_token_sha256
              AND i.revoked_at IS NULL AND i.expires_at > now();
            IF target IS NULL THEN
                RAISE EXCEPTION 'INVITE_INVALID' USING ERRCODE = 'EA404';
            END IF;
            SELECT * INTO a FROM app.load_actor_for_team_change(target);
            SELECT CASE WHEN tm.removed_at IS NULL THEN 'active' ELSE 'removed' END
            INTO row_state FROM app.team_members tm
            WHERE tm.team_id = target AND tm.user_id = a.user_id;
            row_state := coalesce(row_state, 'none');
            IF a.status = 'active' AND a.team_id = target THEN
                RETURN QUERY SELECT target, 'same'::text, NULL::text, row_state;
            ELSIF a.status = 'active' THEN
                SELECT count(*) INTO others FROM app.team_members tm
                WHERE tm.team_id = a.team_id AND tm.removed_at IS NULL AND tm.user_id <> a.user_id;
                IF others = 0 THEN
                    RETURN QUERY SELECT target, 'sole_member'::text, NULL::text, row_state;
                ELSE
                    RETURN QUERY SELECT target, 'not_switchable'::text,
                                        'HAS_OTHER_MEMBERS'::text, row_state;
                END IF;
            ELSE
                RETURN QUERY SELECT target, 'none'::text, NULL::text, row_state;
            END IF;
        END
        $$
    """)
    # 接受邀请第二步：从身份表重新核实 current；p_no_business_data 是唯一信任服务层的判断。
    op.execute(f"""
        CREATE FUNCTION app.accept_invite_commit(
            p_token_sha256 bytea, current_team_has_no_business_data boolean
        ) RETURNS uuid
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE target uuid; a record; others integer;
        BEGIN
            SELECT i.team_id INTO target FROM app.team_invites i
            WHERE i.token_sha256 = p_token_sha256
              AND i.revoked_at IS NULL AND i.expires_at > now();
            IF target IS NULL THEN
                RAISE EXCEPTION 'INVITE_INVALID' USING ERRCODE = 'EA404';
            END IF;
            SELECT * INTO a FROM app.load_actor_for_team_change(target);
            IF a.status = 'active' AND a.team_id = target THEN
                RETURN target;
            END IF;
            IF a.status = 'active' THEN
                SELECT count(*) INTO others FROM app.team_members tm
                WHERE tm.team_id = a.team_id AND tm.removed_at IS NULL AND tm.user_id <> a.user_id;
                IF others > 0 THEN
                    RAISE EXCEPTION 'TEAM_SWITCH_BLOCKED:HAS_OTHER_MEMBERS'
                        USING ERRCODE = 'EA409';
                END IF;
                IF NOT coalesce(current_team_has_no_business_data, false) THEN
                    RAISE EXCEPTION 'TEAM_SWITCH_BLOCKED:HAS_CUSTOMER_DATA'
                        USING ERRCODE = 'EA409';
                END IF;
                -- 只在删除空团队时把团队行锁升级为 FOR UPDATE；自己的成员行已被锁住。
                PERFORM 1 FROM app.teams t WHERE t.id = a.team_id FOR UPDATE;
                DELETE FROM app.teams t WHERE t.id = a.team_id;
            END IF;
            UPDATE app.team_members tm SET
                removed_at = NULL, removed_by = NULL, role = 'member',
                membership_epoch = gen_random_uuid(), joined_at = now()
            WHERE tm.team_id = target AND tm.user_id = a.user_id AND tm.removed_at IS NOT NULL;
            IF NOT FOUND THEN
                INSERT INTO app.team_members(team_id, user_id, role, membership_epoch)
                VALUES (target, a.user_id, 'member', gen_random_uuid());
            END IF;
            RETURN target;
        END
        $$
    """)
    # 角色（Q9）：在团队行锁下判断“操作后至少还有一个管理员”。
    op.execute(f"""
        CREATE FUNCTION app.set_member_role(p_user_id uuid, p_role text) RETURNS void
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE a record; t app.team_members%ROWTYPE; admins integer;
        BEGIN
            SELECT * INTO a FROM app.load_actor_for_team_change(NULL);
            IF a.status <> 'active' THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            IF a.role <> 'admin' THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_ADMIN' USING ERRCODE = 'EA401';
            END IF;
            IF p_role IS NULL OR p_role NOT IN ('admin', 'member') THEN
                RAISE EXCEPTION 'INVALID_ROLE' USING ERRCODE = '22023';
            END IF;
            SELECT * INTO t FROM app.team_members tm
            WHERE tm.team_id = a.team_id AND tm.user_id = p_user_id AND tm.removed_at IS NULL
            FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'EA404';
            END IF;
            IF t.role = 'admin' AND p_role = 'member' THEN
                SELECT count(*) INTO admins FROM app.team_members tm
                WHERE tm.team_id = a.team_id AND tm.removed_at IS NULL AND tm.role = 'admin';
                IF admins <= 1 THEN
                    RAISE EXCEPTION 'LAST_ADMIN' USING ERRCODE = 'EA409';
                END IF;
            END IF;
            UPDATE app.team_members tm SET role = p_role
            WHERE tm.team_id = a.team_id AND tm.user_id = p_user_id;
        END
        $$
    """)
    # 移除（Q9）：软删除并累加 removal_count；随手记转交由服务层在同一事务里完成。
    op.execute(f"""
        CREATE FUNCTION app.remove_member(p_user_id uuid) RETURNS void
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE a record;
        BEGIN
            SELECT * INTO a FROM app.load_actor_for_team_change(NULL);
            IF a.status <> 'active' THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            IF a.role <> 'admin' THEN
                RAISE EXCEPTION 'FORBIDDEN_NOT_ADMIN' USING ERRCODE = 'EA401';
            END IF;
            IF p_user_id = a.user_id THEN
                RAISE EXCEPTION 'CANNOT_REMOVE_SELF' USING ERRCODE = 'EA409';
            END IF;
            PERFORM 1 FROM app.team_members tm
            WHERE tm.team_id = a.team_id AND tm.user_id = p_user_id AND tm.removed_at IS NULL
            FOR UPDATE;
            IF NOT FOUND THEN
                RAISE EXCEPTION 'MEMBER_NOT_FOUND' USING ERRCODE = 'EA404';
            END IF;
            UPDATE app.team_members tm SET
                removed_at = now(), removed_by = a.user_id, removal_count = removal_count + 1
            WHERE tm.team_id = a.team_id AND tm.user_id = p_user_id;
        END
        $$
    """)


def create_identity_policies() -> None:
    """身份表：ENABLE（不 FORCE）、app_runtime 只读、策略按当前团队或本人限定。"""
    for table in IDENTITY_TABLES:
        op.execute(f"ALTER TABLE app.{table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"REVOKE ALL ON app.{table} FROM PUBLIC")
        revoke_api_roles(f"app.{table}")
        op.execute(f"GRANT SELECT ON app.{table} TO app_runtime")
    team = "(SELECT app.current_team_id())"
    me = "(SELECT app.current_user_id())"
    admin = "(SELECT app.current_is_admin())"
    policies = {
        "teams": f"id = {team}",
        "team_members": f"team_id = {team}",
        "team_invites": f"team_id = {team} AND {admin}",
        "profiles": f"user_id = {me}",
    }
    for table, using in policies.items():
        op.execute(
            f"CREATE POLICY {table}_select ON app.{table} FOR SELECT TO app_runtime USING ({using})"
        )


def grant_functions() -> None:
    """函数默认对 PUBLIC 可执行：全部撤销，再只给 app_runtime 授权白名单和 current_user_id。"""
    op.execute("REVOKE ALL ON ALL FUNCTIONS IN SCHEMA app FROM PUBLIC")
    revoke_api_roles("ALL FUNCTIONS IN SCHEMA app")
    op.execute("GRANT EXECUTE ON FUNCTION app.current_user_id() TO app_runtime")
    for signature in DEFINER_FUNCTIONS:
        op.execute(f"GRANT EXECUTE ON FUNCTION app.{signature} TO app_runtime")


def upgrade() -> None:
    # 不暴露 app schema 给 Supabase Data API；前端只通过 FastAPI 读写业务数据。
    op.execute("CREATE SCHEMA app")
    op.execute("REVOKE ALL ON SCHEMA app FROM PUBLIC")
    op.execute("GRANT USAGE ON SCHEMA app TO app_runtime")
    create_tables()
    create_helper_functions()
    create_actor_functions()
    create_team_functions()
    create_membership_functions()
    create_identity_policies()
    grant_functions()


def downgrade() -> None:
    # 与旧迁移一致的保守策略：已有团队数据时拒绝降级，避免误删真实数据。
    op.execute("""DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM app.teams) THEN
            RAISE EXCEPTION 'Teams exist; use scripts/reset-app-schema.py on a local database';
        END IF; END $$""")
    op.execute("DROP SCHEMA app CASCADE")

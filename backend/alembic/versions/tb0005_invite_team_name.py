"""EA-03 增量迁移：接受邀请的两个函数先查身份、加锁后再校验令牌，prepare 返回团队名。

ADR 0014 增补 B.2、B.6 和 B.7 第 5 项：

1. **身份检查放在第一行。** tb0001 的 ``accept_invite_prepare``/``accept_invite_commit``
   先按令牌查邀请，身份检查在之后的 ``load_actor_for_team_change`` 里：没有身份时，
   乱写的令牌得到 ``EA404``，真令牌得到 ``EA403``——没登录的人可以借此判断一个令牌是否有效。
   现在第一条语句就检查 ``app.current_user_id()``，没有身份时不论令牌真假都得到同一个
   ``EA403 TEAM_REQUIRED``（测试第 40 项）。
2. **拿到团队锁之后再校验一次令牌。** 第一次查令牌只用来确定要锁哪个团队；等锁期间管理员可能
   撤销了链接或生成了新链接（两者都持有同一团队行锁），所以加锁后重新查一次，失效时同样
   ``EA404 INVITE_INVALID``，不返回团队名，``same`` 分支也不会用已失效的链接报成功（测试第 41 项）。
   函数是 VOLATILE，PL/pgSQL 中每条语句取新快照，所以第二次查询能看到等锁期间已提交的撤销。
3. **prepare 返回 ``team_name``**（目标团队的 ``teams.name``）：只给已登录、持有有效链接的人看，
   不返回成员、公司资料等其他信息（增补 B.2）。

为什么 prepare 要 DROP 再 CREATE：PostgreSQL 的 ``CREATE OR REPLACE FUNCTION`` 不能修改
``RETURNS TABLE`` 的列。DROP 会连带删掉函数上的授权，所以重建后要重新
``REVOKE ... FROM PUBLIC``（tb0004 已对迁移角色撤销函数的默认 PUBLIC EXECUTE，这里仍显式写，
不依赖默认值）并 ``GRANT EXECUTE ... TO app_runtime``，否则 SECURITY DEFINER 白名单测试失败。
参数不变，白名单里的签名 ``accept_invite_prepare(bytea)`` 不变。commit 的返回类型不变，
用 ``CREATE OR REPLACE``（授权保留），但同样重写一次授权，两个函数的处理保持一致。

可重复执行：``DROP FUNCTION IF EXISTS`` 加 ``CREATE``，``CREATE OR REPLACE``，授权语句幂等；
停在 tb0003/tb0004 的库升级后与新库相同。只改函数，不动数据。

迁移冻结规则：本文件推送后按字节冻结（``backend/alembic/versions.sha256``），
以后的变化写新 revision。
"""

from alembic import op

revision = "tb0005"
down_revision = "tb0004"
branch_labels = None
depends_on = None

SUPABASE_API_ROLES = ("anon", "authenticated", "service_role")
DEFINER = "SECURITY DEFINER SET search_path = app, pg_temp"
FUNCTIONS = ("accept_invite_prepare(bytea)", "accept_invite_commit(bytea, boolean)")

# 两个函数共用的令牌查询：有效 = 存在、未撤销、未过期。返回目标团队 ID，无效时为 NULL。
VALID_INVITE = """
    SELECT i.team_id FROM app.team_invites i
    WHERE i.token_sha256 = p_token_sha256
      AND i.revoked_at IS NULL AND i.expires_at > now()
"""

IDENTITY_FIRST = """
    IF app.current_user_id() IS NULL THEN
        RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
    END IF;
"""

# 加锁之后再查一次，并要求仍指向同一个团队（令牌哈希唯一，团队不会变；写出来是为了读者放心）。
REVALIDATE_AFTER_LOCK = f"""
    SELECT * INTO a FROM app.load_actor_for_team_change(target);
    IF NOT EXISTS ({VALID_INVITE} AND i.team_id = target) THEN
        RAISE EXCEPTION 'INVITE_INVALID' USING ERRCODE = 'EA404';
    END IF;
"""


def grant(signature: str) -> None:
    """白名单函数的授权：撤销 PUBLIC 和 Supabase API 角色，只给 app_runtime EXECUTE。"""
    op.execute(f"REVOKE ALL ON FUNCTION app.{signature} FROM PUBLIC")
    roles = ",".join(f"'{role}'" for role in SUPABASE_API_ROLES)
    op.execute(f"""
        DO $$ DECLARE r text; BEGIN
            FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ({roles}) LOOP
                EXECUTE format('REVOKE ALL ON FUNCTION app.{signature} FROM %I', r);
            END LOOP;
        END $$
    """)
    op.execute(f"GRANT EXECUTE ON FUNCTION app.{signature} TO app_runtime")


def create_prepare() -> None:
    op.execute("DROP FUNCTION IF EXISTS app.accept_invite_prepare(bytea)")
    op.execute(f"""
        CREATE FUNCTION app.accept_invite_prepare(p_token_sha256 bytea)
        RETURNS TABLE(team_id uuid, team_name text, current_state text, current_reason text,
                      target_row text)
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        #variable_conflict use_column
        DECLARE target uuid; target_name text; a record; others integer; row_state text;
        BEGIN
            {IDENTITY_FIRST}
            target := ({VALID_INVITE});
            IF target IS NULL THEN
                RAISE EXCEPTION 'INVITE_INVALID' USING ERRCODE = 'EA404';
            END IF;
            {REVALIDATE_AFTER_LOCK}
            SELECT t.name INTO target_name FROM app.teams t WHERE t.id = target;
            SELECT CASE WHEN tm.removed_at IS NULL THEN 'active' ELSE 'removed' END
            INTO row_state FROM app.team_members tm
            WHERE tm.team_id = target AND tm.user_id = a.user_id;
            row_state := coalesce(row_state, 'none');
            IF a.status = 'active' AND a.team_id = target THEN
                RETURN QUERY SELECT target, target_name, 'same'::text, NULL::text, row_state;
            ELSIF a.status = 'active' THEN
                SELECT count(*) INTO others FROM app.team_members tm
                WHERE tm.team_id = a.team_id AND tm.removed_at IS NULL AND tm.user_id <> a.user_id;
                IF others = 0 THEN
                    RETURN QUERY SELECT target, target_name, 'sole_member'::text, NULL::text,
                                        row_state;
                ELSE
                    RETURN QUERY SELECT target, target_name, 'not_switchable'::text,
                                        'HAS_OTHER_MEMBERS'::text, row_state;
                END IF;
            ELSE
                RETURN QUERY SELECT target, target_name, 'none'::text, NULL::text, row_state;
            END IF;
        END
        $$
    """)
    grant(FUNCTIONS[0])


def create_commit() -> None:
    # 与 tb0001 相比只多了第一行的身份检查和加锁后的令牌复核；其余按两个维度的组合处理不变。
    op.execute(f"""
        CREATE OR REPLACE FUNCTION app.accept_invite_commit(
            p_token_sha256 bytea, current_team_has_no_business_data boolean
        ) RETURNS uuid
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE target uuid; a record; others integer;
        BEGIN
            {IDENTITY_FIRST}
            target := ({VALID_INVITE});
            IF target IS NULL THEN
                RAISE EXCEPTION 'INVITE_INVALID' USING ERRCODE = 'EA404';
            END IF;
            {REVALIDATE_AFTER_LOCK}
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
    grant(FUNCTIONS[1])


def upgrade() -> None:
    create_prepare()
    create_commit()


def downgrade() -> None:
    """恢复 tb0001 的函数定义（先查令牌、不复核、不返回团队名）；只改函数，不动数据。"""
    op.execute("DROP FUNCTION IF EXISTS app.accept_invite_prepare(bytea)")
    op.execute(f"""
        CREATE FUNCTION app.accept_invite_prepare(p_token_sha256 bytea)
        RETURNS TABLE(team_id uuid, current_state text, current_reason text, target_row text)
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        #variable_conflict use_column
        DECLARE target uuid; a record; others integer; row_state text;
        BEGIN
            target := ({VALID_INVITE});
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
    grant(FUNCTIONS[0])
    op.execute(f"""
        CREATE OR REPLACE FUNCTION app.accept_invite_commit(
            p_token_sha256 bytea, current_team_has_no_business_data boolean
        ) RETURNS uuid
        LANGUAGE plpgsql VOLATILE {DEFINER}
        AS $$
        DECLARE target uuid; a record; others integer;
        BEGIN
            target := ({VALID_INVITE});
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
    grant(FUNCTIONS[1])

"""EA-10 增量迁移：发件人英文姓名，单独一列，只能由本人写（PO 2026-12-25 决定 Q1）。

英文跟进邮件的落款要用英文名；``profiles.name`` 是同事认得的中文名，录入人和 Excel 都在用，
所以不复用它。默认空字符串：没填时邮件里留占位符并提示去填，不自动取其他值。

- 列上限 120；接口按去首尾空白后 100 个字符检查，列上限只是兜底。
- ``app_runtime`` 对 ``profiles`` 没有写权限，写入走 SECURITY DEFINER 函数
  ``app.set_my_sender_name``：没有用户参数，只写当前登录用户自己的那一行。
  参数为 NULL 表示不改（和 ``upsert_my_profile`` 同一约定），空字符串表示清空。
- 不改 ``upsert_my_profile``，不改任何 RLS 策略：谁能读 ``profiles`` 和原来一样。

不回填。降级：先删函数再删列，已填的英文姓名会丢失。

迁移只导入 ``alembic.op``，不读取本文件以外的任何内容（撤销授权的循环是从 tb0001 抄来的）。
推送后按字节冻结（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0011"
down_revision = "tb0010"
branch_labels = None
depends_on = None

#: 本迁移新增的 definer 函数签名（SECURITY DEFINER 白名单测试的期望值）。
SENDER_NAME_FUNCTION = "set_my_sender_name(text)"


def upgrade() -> None:
    op.execute("ALTER TABLE app.profiles ADD COLUMN sender_name varchar(120) NOT NULL DEFAULT ''")
    op.execute("""
        CREATE FUNCTION app.set_my_sender_name(p_sender_name text)
        RETURNS void
        LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = app, pg_temp
        AS $$
        DECLARE me uuid := app.current_user_id();
        BEGIN
            IF me IS NULL THEN
                RAISE EXCEPTION 'TEAM_REQUIRED' USING ERRCODE = 'EA403';
            END IF;
            INSERT INTO app.profiles AS p (user_id, sender_name)
            VALUES (me, coalesce(btrim(p_sender_name), ''))
            ON CONFLICT (user_id) DO UPDATE SET
                sender_name = coalesce(btrim(p_sender_name), p.sender_name),
                updated_at = now();
        END
        $$
    """)
    function = f"FUNCTION app.{SENDER_NAME_FUNCTION}"
    op.execute(f"REVOKE ALL ON {function} FROM PUBLIC")
    op.execute(f"""
        DO $$ DECLARE r text; BEGIN
            FOR r IN SELECT rolname FROM pg_roles
                WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
                EXECUTE format('REVOKE ALL ON {function} FROM %I', r);
            END LOOP;
        END $$
    """)
    op.execute(f"GRANT EXECUTE ON {function} TO app_runtime")


def downgrade() -> None:
    op.execute(f"DROP FUNCTION IF EXISTS app.{SENDER_NAME_FUNCTION}")
    op.execute("ALTER TABLE app.profiles DROP COLUMN IF EXISTS sender_name")

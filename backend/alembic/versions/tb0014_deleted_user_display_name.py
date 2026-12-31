"""EA-CLOUD-05：``_display_name`` 对已软删除的账号返回“已删除的用户”（ADR 0014“删除用户”第 5 步）。

删除用户时，认证服务对账号做的是软删除：``auth.users`` 那一行留着（历史记录的录入人靠用户编号
找到它），``deleted_at`` 写上时间，邮箱换成一串不带 ``@`` 的哈希。tb0001 的 ``_display_name``
在没有姓名时取邮箱 ``@`` 之前的部分；哈希里没有 ``@``，``split_part`` 会把整串哈希当成名字，
显示给同团队的同事。删除脚本同时会删掉这个人的 ``profiles`` 行，所以姓名那一支也是空的。

本迁移只用 ``CREATE OR REPLACE`` 替换这一个函数的函数体：``auth.users.deleted_at`` 不为空时
固定返回“已删除的用户”，先于姓名和邮箱判断（账号删除之后才出现的 ``profiles`` 行也不会被显示）；
没有删除的账号，结果和 tb0001 完全相同。参数、返回类型、``LANGUAGE sql STABLE``、
``SET search_path`` 都不变；``CREATE OR REPLACE`` 保留函数的 owner 和授权（它仍然只在 definer
函数体内被调用，不授予 ``app_runtime``）。不改表、策略、授权和数据。

必须在第一次运行删除脚本之前上线：脚本执行前会核对库的 revision。
降级把函数体恢复成 tb0001 的写法。迁移只导入 ``alembic.op``，不读取本文件以外的任何内容。
推送后按字节冻结（``backend/alembic/versions.sha256``），以后的变化写新 revision。
"""

from alembic import op

revision = "tb0014"
down_revision = "tb0013"
branch_labels = None
depends_on = None

DELETED_USER_NAME = "已删除的用户"


def upgrade() -> None:
    op.execute(f"""
        CREATE OR REPLACE FUNCTION app._display_name(uid uuid) RETURNS text
        LANGUAGE sql STABLE SET search_path = app, pg_temp
        AS $$
            SELECT CASE
                WHEN u.deleted_at IS NOT NULL THEN '{DELETED_USER_NAME}'
                ELSE coalesce(
                    nullif(trim(p.name), ''),
                    nullif(split_part(u.email, '@', 1), ''),
                    '成员'
                )
            END
            FROM auth.users u LEFT JOIN app.profiles p ON p.user_id = u.id
            WHERE u.id = uid
        $$
    """)


def downgrade() -> None:
    op.execute("""
        CREATE OR REPLACE FUNCTION app._display_name(uid uuid) RETURNS text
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

"""团队基线之后的第一个增量迁移：public schema 不对 Supabase Data API 暴露（ADR 0014 第 4 节）。

为什么是新 revision 而不是改 tb0003：已经按 tb0003 建过的库（PR #9 审查期间的 de6c8f7、
aa21f42 等）不会重新执行 tb0003，改它对这些库无效。规则：迁移一旦在任何环境执行过就不再
修改，变化一律写新 revision
（CI 的 scripts/check_migrations_immutable.py 对 main 上已有的迁移强制这一点）。

做三件事：
1. ``public.alembic_version``（alembic 自建，Supabase 默认权限让 anon/authenticated/service_role
   经 ``/rest/v1`` 可读、可插、可改、可删）：撤销 PUBLIC 和三个 API 角色的全部权限，只保留
   tb0003 授予 app_runtime 的 SELECT。否则任何持有前端公开 key 的人都能改 revision，
   让所有新连接的版本检查失败、全部业务接口 503，或把旧库标成最新绕过检查。
2. 迁移角色（当前用户）在 public 中以后新建的表、序列、函数，不再按 Supabase 预置的默认权限
   授予三个 API 角色。
3. 函数的 EXECUTE 默认对 PUBLIC 开放，而且这个默认值是全局的，按 schema 撤销删不掉它：
   ``ALTER DEFAULT PRIVILEGES FOR ROLE <迁移角色> REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC``
   （不带 IN SCHEMA）。
   app schema 中 SECURITY DEFINER 白名单函数的 EXECUTE 由 tb0001 显式授予 app_runtime，不受影响；
   以后新增的函数同样必须显式授权。public 中目前没有迁移创建的函数；不批量撤销 public 中的
   其他对象，避免误改不属于本应用的东西，由结构元测试保证 public 中没有对象暴露给 API 角色。

为什么函数要全局撤销：按 schema 的默认权限只能在全局默认之上“追加”，不能去掉全局授予的权限；
函数对 PUBLIC 的 EXECUTE 是内置的全局默认，所以只有不带 IN SCHEMA 的撤销才有效。

副作用（架构师决定，ADR 0014 第 4 节）：
- 对迁移角色以后在任何 schema（包括 app）新建的函数都生效：app 中的函数仍要写显式的
  ``REVOKE ALL ... FROM PUBLIC`` 和对 app_runtime 的 GRANT；
- 以后用 CREATE EXTENSION 安装的函数也不再对 PUBLIC 可执行：迁移安装扩展时要显式把需要的函数
  授予 app_runtime；
- 只影响迁移角色创建的对象；supabase_admin 在 public 的默认权限仍授予三个 API 角色，
  所以由结构元测试和 Data API 测试兜底。

幂等：在 de6c8f7（tb0003 没有撤销）和 aa21f42（tb0003 已撤销）上建的库都能升级到 tb0004，
结果与新库相同；REVOKE 对没有的权限是空操作。只改权限，不动数据。
"""

from alembic import op

revision = "tb0004"
down_revision = "tb0003"
branch_labels = None
depends_on = None

SUPABASE_API_ROLES = ("anon", "authenticated", "service_role")


def for_each_api_role(template: str) -> None:
    """对存在的 Supabase API 角色执行 ``template``（``%I`` 处填角色名）。

    纯 PostgreSQL 中可能没有这些角色，所以先查 pg_roles。
    """
    roles = ",".join(f"'{role}'" for role in SUPABASE_API_ROLES)
    op.execute(f"""
        DO $$ DECLARE r text; BEGIN
            FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ({roles}) LOOP
                EXECUTE format('{template}', r);
            END LOOP;
        END $$
    """)


def upgrade() -> None:
    op.execute("REVOKE ALL ON public.alembic_version FROM PUBLIC")
    for_each_api_role("REVOKE ALL ON public.alembic_version FROM %I")
    for kind in ("TABLES", "SEQUENCES", "FUNCTIONS"):
        for_each_api_role(f"ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON {kind} FROM %I")
    op.execute("ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC")


def downgrade() -> None:
    # 有意不恢复（架构师决定）：不向 Data API 角色或 PUBLIC 重新授予任何权限，也不恢复默认权限。
    # app_runtime 对 alembic_version 的 SELECT 属于 tb0003，由 tb0003 的降级撤销。
    pass

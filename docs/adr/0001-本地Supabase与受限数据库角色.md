# 0001：本地 Supabase 与受限数据库角色

- 日期：2026-09-12
- 状态：已采纳

## 背景

用户要求第一版真实可运行，并允许使用本机 Docker。M1 需要真实账号、邮件恢复、展会持久化及用户隔离，目前未配置云端项目。

## 备选方案

- 直接使用托管 Supabase：接近生产环境，需要云端项目和邮件配置。
- 只启动 PostgreSQL，自己实现账号：需要另写密码和恢复机制，偏离既定 Supabase Auth 方向。
- Supabase CLI 启动本地所需容器：保留既定身份 API 和 PostgreSQL，支持离线开发邮件收件箱。

## 决定与理由

采用第三种。锁定 CLI 依赖，启动数据库、Auth、网关和邮件服务，暂不启动 Storage/Studio 等未使用服务。云端托管方向保留，部署时单独配置及验收。

业务表放在未对 Data API 暴露的 app schema。Alembic 使用独立迁移凭证，FastAPI 使用非 owner、无 BYPASSRLS 的 app_runtime；事务内设置 app.user_id，仓储归属过滤和 FORCE RLS 同时生效。

M1 由固定 Supabase Auth 服务的 `/auth/v1/user` 验证 token，应用只使用其返回的用户 ID，不自行 decode 后信任身份。未来需要减少网络开销时再实现本地 JWKS 校验和轮换缓存。

## 代价与影响

- 本地需要 Docker、磁盘和 CLI 镜像；本地邮件不能替代生产 SMTP 验收。
- 每次认证增加网络调用；Auth 不可用时业务请求失败。
- Windows 运行时数据库使用 asyncpg；同步迁移使用 psycopg，维护两种驱动配置。
- 环境生成脚本只允许本地数据库，保留现有数据；高权限凭证不能进入浏览器或普通业务查询。

关联：[技术方案](../技术方案与后端架构_V0.1.md)、[开发计划](../前后端开发计划_V0.1.md)、[开发记录](../开发记录.md)、[运行说明](../../README.md)。

# 0009：单机容器与 HTTPS 入口

- 日期：2026-09-14
- 状态：已采纳（部署文件及本地镜像验证，公网部署待执行）

## 背景与备选

第一版需要手机 HTTPS 麦克风、同域 API、可重复运行和独立维护命令。可选托管前后端拆分、单机容器或多个系统进程。暂未确定具体云平台/域名，不预先创建收费资源。

## 决定与理由

提供 Docker Compose 单机方案，保留 Next.js、FastAPI 和外部 Supabase。Caddy 管理统一入口及自动 HTTPS，API/web 只在私网监听，域名与证书签发需实际部署验收。

Next.js 开启 standalone，多阶段镜像显式复制 public/.next/static。NEXT_PUBLIC_SUPABASE_* 是编译期公开参数，不能靠运行变量改变浏览器配置。API 从 uv.lock 导出不含开发依赖的 requirements.lock，按哈希安装二进制包，非 root/只读运行，/tmp 为临时盘。

迁移/清理使用 maintenance profile，不随 API 启动自动迁移，不向 API 注入管理数据库连接。关闭默认 URL access log，保留已有 request_id 日志。API 信任容器私网网关的协议转发头，因此不得独立发布到公网。

新增 /api/v1/ready，以三秒预算检查数据库连接和当前摘要表查询权限；/health 仍仅表示进程存活。Compose 以 service_healthy 控制初次依赖启动，运行中 unhealthy 不是自动重启机制。

## 代价与限制

单机是单点，未实现高可用、零停机、账号限额或监控告警。Supabase Auth/Storage/角色仍需配置；readiness 不验证外部模型或全部业务。基础镜像固定大版本，正式发布应保留 digest 和不同 IMAGE_TAG。依赖变化需同步生产/开发锁导出；冒烟虚构公开配置的 web 镜像不能直接上线。

提供每五分钟执行的 systemd 清理模板，未安装到服务器。生产专用维护权限、积压监控及备份恢复待落实。psycopg sslmode 转 asyncpg ssl 已明确处理，云端 TLS/网络未实测。

## 验证与关联

本地构建 Linux 镜像，无凭证冒烟只绑定回环随机端口，真实 Caddy/Next/FastAPI 路由及 Linux PyAV 解码，结束清理本次随机 Compose 项目。它不代表公网 TLS、Supabase 云端、真机或备份验收。

[部署说明](../../deploy/README.md)、[开发计划](../前后端开发计划_V0.1.md)、[开发记录](../开发记录.md)。依据：[Next standalone](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)、[Compose 启动依赖](https://docs.docker.com/compose/how-tos/startup-order/)、[Caddy HTTPS](https://caddyserver.com/docs/automatic-https)。Next 已读取安装版本文档，Compose/Caddy 于 2026-09-14 核对官方文档。

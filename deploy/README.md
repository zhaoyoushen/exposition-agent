# 单机容器部署

本机日常测试优先使用根目录 `compose.yaml` 和 `scripts/start-compose.ps1`，见 [README 本地启动](../README.md#现在启动)。手机真机测试用局域网 HTTPS：`compose.lan.yaml` + `Caddyfile.lan`，由 `scripts/start-lan-https.ps1` 启动，见[局域网 HTTPS 与证书](../docs/真机测试/局域网HTTPS与证书.md)；它只用于开发机，不是公网部署。这里的配置用于公网部署，独立于本地测试项目。

这些文件用于 Linux Docker Engine/Compose 部署准备，Supabase 为外部服务。当前没有创建云资源、配置真实域名/凭证或部署生产定时器，不能将本地容器验证当作 M5 完成。

## 结构与配置

Caddy 暴露 80/443，镜像固定为 `caddy:2.11.9`（升级时同步修改 `compose.yaml`、`compose.smoke.yaml`、`compose.lan.yaml`，并重新运行容器冒烟和 `scripts/test-lan-gateway.py`），`/api/v1/*` 保留原路径转发 FastAPI，其他请求转给 Next.js。API/web 不发布宿主机端口。生产 Compose 等待 API 数据库就绪、web 登录页健康后再启动网关；运行中的 unhealthy 不会自动重启，restart 策略处理的是进程退出，不代替监控。

**网关的时间上限（EA-CLOUD-02）**：`deploy/Caddyfile` 的全局选项 `servers > timeouts` 设了读请求头 10 秒（`read_header`）、读请求体 150 秒（`read_body`）、空闲连接 120 秒（`idle`），不设写出上限（转写和跟进邮件的回应最长要等 85 秒）。选项名按 [Caddy 全局选项文档](https://caddyserver.com/docs/caddyfile/options)核对。

- 读请求体的 150 秒是整个上传的总时长，不是“多久没动静”。到点网关切断上传，客户端看到的回答不固定：HTTP/1.1 上 499 和 504 都有；HTTP/2 上是 502 或流错误（QA EA-QA-42 在 150 秒的上限下重新实测，Caddy 2.11.9）。10 MB 的录音要求上行平均不低于约 70 KB/s（10 × 1024 × 1024 字节 ÷ 150 秒 ≈ 69,905 字节/秒），这只适用于别的客户端；网页的录音最长 3 分钟（约 2.5 MB），在网页自己的 120 秒时限内传完要求上行不低于约 21 KB/s，和加这组上限之前的 main 相同。
- 看监控时注意：网关每切断一个慢速上传，API 日志里会记一条 500，原因是客户端断开（`ClientDisconnect`）；客户端在请求中途自己断开时，main 也记同样的一条（QA EA-QA-42）。
- 150 秒有意比网页自己的转写请求时限长（120 秒，`apps/web/src/lib/local-queue/queue-api.ts` 的 `TRANSCRIBE_TIMEOUT_MS`）：平常是网页先放弃，录音留在手机的队列里自动重传。改网页的这个时限时，网关的上限要跟着保持明显更长。
- 网页的计时晚到时（例如页面被系统挂起），仍可能是网关先切断。触发条件是三项同时成立：网页的计时晚了 30 秒以上，上传超过 150 秒，连接是 HTTP/1.1。这时网页收到 499、502 或 504 都按暂时失败处理：录音留在手机上，自动重传；已经到期的内容也不会因此删除，不管断在读本人信息、上传录音还是提交文字（EA-CLOUD-06。499 和 504 QA EA-QA-46 经过真实网关实测：录音留在手机上，自动重传，服务器上各只有一条；502 QA EA-QA-42 实测过）。
- 别家的代理切断慢速上传时常见的回答是 408，网页同样按暂时失败处理（EA-CLOUD-06）。
- 前面再加代理或防火墙时：它自己回的 403、404、407 等页面，或 200 的登录页，网页都不当作 API 的回答，内容留在手机上再试（技术提案第 4.6 节）。它的正文上限不能小于 API 的（录音 10 MB、照片 5 MB）：它回的 413 算明确拒绝，录音或照片停在“转写失败”“识别失败”，满 7 天从手机上删除。
- 用 `SITE_ADDRESS` 以外的域名访问时看到什么（QA EA-QA-46 实测）：打开 https 是证书或 TLS 握手错误，因为网关没有这个域名的证书，看不到 421；打开 http 是 308，跳到 https 以后同样握手失败。所以域名解析对了、浏览器却报证书或握手错误时，先核对 `SITE_ADDRESS` 是不是这个域名。421 只在握手用的是网关自己的域名、请求里写的却是别的主机名时出现，这时查前面的代理有没有改写 `Host`。局域网配置（`Caddyfile.lan`）用 `LAN_IP` 以外的 IP 访问时也是 421，核对 `LAN_IP`。
- 回应阶段不算在内：请求体读完以后持续 200 秒的流式回应没有被切断（上限 150 秒、Caddy 2.11.9、HTTP/1.1 实测）。
- 这组上限只管 Caddyfile 里写出的站点。用域名部署时，自动 HTTPS 另建的 80 端口跳转服务器不受它管，仍是 Caddy 默认值（读请求头 1 分钟、空闲 5 分钟）。读请求头 60 秒已实测（QA EA-QA-42）；空闲 5 分钟来自 Caddy 文档，观察不到，因为跳转服务器回答后立刻断开连接。
- HTTP/1.1 明文入口、HTTPS 上的 HTTP/1.1 和 HTTP/2 都测过（QA EA-QA-42，本机，HTTPS 用 Caddy 自签证书）；只有 HTTP/3 没有测。`Caddyfile.lan`（开发机）没有设这组上限。

API 使用非 root 用户和只读根文件系统，/tmp 为临时盘；web 使用 node 用户。迁移使用单独 maintenance profile，管理数据库凭证不进入 API/web。镜像不复制 .env、开发凭证或测试数据。基础镜像目前固定大版本，正式发布前记录实际 digest 和应用 IMAGE_TAG，以便追溯，而非每次覆盖唯一镜像。

在仓库根目录、三个目标文件尚不存在时复制模板：

```powershell
Copy-Item deploy/.env.example deploy/.env
Copy-Item deploy/.env.api.example deploy/.env.api
Copy-Item deploy/.env.maintenance.example deploy/.env.maintenance
```

在实际服务器用自己的配置替换占位符，文件只允许运维账号读取（Linux 可设置权限 600）。这些真实文件已被 .gitignore 排除。不要在聊天或终端日志中输出密钥；`docker compose config` 请用 `--quiet`，完整输出会展开凭证。

| 文件 | 内容 | 修改后操作 |
|---|---|---|
| .env | 域名、端口、镜像标签、公开 Supabase URL/key | 公开配置需重建 web，域名需重建 gateway |
| .env.api | 受限 DATABASE_URL、Auth 和模型密钥 | 重建 API 容器 |
| .env.maintenance | 迁移用管理数据库连接 | 下次一次性命令读取 |

### 禁止启用 LangSmith/LangChain 追踪

**任何环境都绝不能启用追踪**：追踪会把提示词里的客户原文和模型输出上传到 LangSmith，即使没有 API Key 也会尝试发送。不要在 `.env.api`、`.env.maintenance`、Compose 或宿主机环境中设置 `LANGSMITH_TRACING`、`LANGCHAIN_TRACING_V2`、`LANGSMITH_TRACING_V2`、`LANGCHAIN_TRACING`、`LANGCHAIN_HANDLER`、`LANGSMITH_OTEL_ENABLED`/`LANGCHAIN_OTEL_ENABLED`、`LANGSMITH_OTEL_ONLY`/`LANGCHAIN_OTEL_ONLY`，也不要配置 `LANGSMITH_API_KEY`/`LANGSMITH_ENDPOINT` 等凭证或上报地址。

后端在导入 LangChain 之前会把这些开关强制改写为 `false` 并删除凭证/地址，再设置 langsmith 进程级 `enabled=False`。`APP_ENV=production` 时若发现任一开关为开启值（非空且不是 `false`/`0`/`no`/`off`），API 拒绝启动，日志出现 `TracingConfiguredError` 和变量名（不含值）；删除变量后重建 API 容器即可。开发/测试环境只打 `!!!` 警告并强制关闭（同一个进程里同一个变量只警告一次）。

**配错时的表现：API 容器反复重启。** Compose 里 API 是 `restart: unless-stopped`，进程因为 `TracingConfiguredError` 退出后 Docker 会一次次把它拉起来，`docker compose ps` 里 api 的状态是 `Restarting`（或刚启动又退出），网关返回 502，`/ready` 一直不通。看到这种情况先读日志，不要反复重建：

```bash
docker compose --env-file deploy/.env -f deploy/compose.yaml logs --tail 50 api
```

日志里有 `TracingConfiguredError` 和要删除的变量名。其他启动检查不通过（例如 `UnsafeConfiguration`、运行账号能绕过 RLS、数据库修订号不对）也是同样的表现，同样先读这段日志。

只配了 `LANGSMITH_API_KEY`、`LANGSMITH_ENDPOINT` 这类凭证或上报地址、没有开任何开关时，生产环境照常启动（追踪并没有开），日志里有一条 `!!!` 警告写明变量名：这些变量已被删除、不会生效，请从部署环境里去掉。实现见 `backend/src/app/shared/infrastructure/tracing_guard.py`。

NEXT_PUBLIC_SUPABASE_URL 和 publishable key 会编译进浏览器；后改运行环境变量不能改变已有前端镜像。BACKEND_ORIGIN 在容器构建时固定为 `http://api:8000`，外部请求通常由 Caddy 直接路由到 API。Supabase URL 必须是手机/PC 都能访问的 HTTPS 地址，不要填容器 localhost。

## Supabase 准备

使用独立的生产 Supabase 项目，保留 Auth 的 auth.users。迁移前通过受控 SQL 管理终端创建 `app_runtime` 登录角色：NOSUPERUSER、NOCREATEDB、NOCREATEROLE、NOINHERIT、NOBYPASSRLS，并设置强密码；它不是表 owner。角色存在时先检查属性，不重建或重置已有数据库。上线前（迁移完成、对外开放之前）须核对 Data API 暴露（ADR 0014 第 4 节）：对 public 及其他 Data API 暴露的 schema 中的每个表和函数，分别用 publishable key、登录用户的 JWT、service key 请求 `https://<项目>/rest/v1/<表>`（读、插入、修改、删除）和 `https://<项目>/rest/v1/rpc/<函数>`（调用），必须全部被权限拒绝（42501，不能只是“找不到”）；并对该库运行 `tests/test_team_structure.py` 中的行为元测试、清单断言和授权检查。Supabase 管理角色 `supabase_admin` 在 public 中创建的对象仍会自动授予三个 API 角色，本项目迁移管不到，这些检查会发现它们，必须处理。云端项目的默认权限可能与本地 CLI 栈不同。上面的 42501 核对要在 Data API 还开着时做，做完再按下面的步骤关闭它。业务迁移由项目管理员执行，团队基线 tb0001–tb0003（ADR 0014）会建立 app schema、身份表与 SECURITY DEFINER 函数、业务表、逐表逐命令授权、FORCE RLS 和触发器。迁移链已于 EA-02a 重置：曾按旧 0001–0009 迁移的库没有真实数据时新建空库再迁移；不要对有数据的库执行。不要在生产运行 scripts/configure-local.py。

**关闭 Data API（EA-SEC-03，对外开放前必做）**：应用只经自己的后端读写数据，从不调用 `/rest/v1` 或 `/graphql/v1`。在 Supabase 控制台打开该项目的 Integrations → Data API，关掉 “Enable Data API”，保存后在仓库根目录运行（publishable key 是公开值，不要用 secret key 或旧式 service_role key，命令会拒绝）：

```powershell
uv run --project backend python scripts/check-data-api-off.py --url https://<项目>.supabase.co --key <publishable key>
```

退出码 0 才算完成。命令打印每个请求的状态码和回应正文的前 300 个字符（不打印 key），失败时写明是哪一种：

- `still on`：Data API 还开着。有请求返回 2xx，或回应带 PostgREST 的错误码（PGRST 开头，或五位 SQLSTATE，例如 42501）。回控制台关闭后重新运行。
- `cannot tell`：无法判断，不等于“还开着”，也不等于“已关闭”。只要有一个回应不在脚本的已知“已关闭”回应（`OFF_ANSWERS`）里就是这个结果，例如没有错误码的 401、重定向、HTML 错误页、连不上。先核对地址和 key 再运行一次。

地址或 key 写错时：地址不是能连上的 Supabase 项目，结果是 `cannot tell`。`/auth/v1/settings` 不检查 key，所以命令不会直接指出 key 写错；Data API 开着而 key 写错时，本地网关不检查 key，结果仍是 `still on`；云端网关可能只回没有错误码的 401（未验证），结果是 `cannot tell`。两种都不会当成已关闭。Data API 确实关着时，key 写错也会通过，这个结论仍然是对的。

**第一次在云端运行可能得到 `cannot tell`，这是有意的**：已知的“已关闭”回应目前只有本地栈实测的一种（503，`{"message":"name resolution failed"}`），云端关闭后的回应可能不同，还没有人见过。这时：

1. 看打印出的状态码和正文，并在控制台确认 “Enable Data API” 已经关闭。
2. 把命令打印的全部状态码和正文发回给开发和架构师评审。不要当成“Data API 还开着”来处理，也不要跳过这项检查，或在得到退出码 0 之前对外开放。
3. 评审确认后，用一个小的、经过评审的改动把云端的回应加进 `OFF_ANSWERS`，再运行一次，退出码 0 才算完成。

第一次在云端运行时，不论结果如何（包括退出码 0），都要把全部五个探测请求的状态码和正文保存下来，发回评审。

目前还没有云端项目，控制台位置和这条命令都没有在云端验证过；数据库层的权限撤销和它们的测试不因此减少。

连接分别用 `postgresql+asyncpg://app_runtime:...@host:port/postgres` 和 `postgresql+psycopg://admin:...@host:port/postgres`，密码中的特殊字符必须 URL 编码。按供应商连接指引启用 TLS；asyncpg 使用 `?ssl=require`，psycopg 使用 `?sslmode=require`。优先选择可提供所需角色和完整会话语义的直接/会话连接，实际连通性与 RLS 必须复测；未验证事务池模式和生产 IPv6/IPv4 网络。

**运行连接和运行角色的云端核对（EA-CLOUD-01，上线前逐项核对；都没有在云端验证过）**：

- [ ] 在云端选定的连接方式（直连或会话连接池）上，API 的连接执行 `SHOW statement_timeout` 必须返回 `5s`，`SHOW idle_in_transaction_session_timeout` 必须返回 `30s`。API 把这两个上限作为连接的启动参数发给数据库（只对 API 的连接，不改角色和数据库的默认值）；连接池代理有可能丢掉启动参数。API 容器启动后在仓库根目录执行（PowerShell；本机测试栈上同样的代码返回 `5s` 和 `30s`，这条命令本身没有在 Compose 或云端跑过）：

  ```powershell
  @'
  import asyncio
  from sqlalchemy import text
  from app.shared.infrastructure.config import Settings
  from app.shared.infrastructure.db_availability import create_runtime_engine

  async def main():
      engine = create_runtime_engine(Settings().database_url.get_secret_value())
      async with engine.connect() as connection:
          for name in ("statement_timeout", "idle_in_transaction_session_timeout"):
              print(name, (await connection.execute(text(f"SHOW {name}"))).scalar_one())
      await engine.dispose()

  asyncio.run(main())
  '@ | docker compose --env-file deploy/.env -f deploy/compose.yaml exec -T api python -
  ```

  返回的不是 `5s` 和 `30s`（例如 `0` 或 `2min`）说明这种连接方式丢掉了设置：把结果报给开发和架构师，不要自行改数据库的默认值。这时请求仍然有上限——API 自己等一条语句最多 8 秒就放弃——只是数据库不会主动取消超时的语句，也不会主动断开空闲太久的事务（它拿着的锁会一直挡住别人）。
- [ ] `app_runtime` 不是任何角色的成员，也没有“可建角色、可建库、可做复制”。用管理终端执行，两条都应当没有结果行：

  ```sql
  SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
  WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = 'app_runtime');
  SELECT rolname FROM pg_roles WHERE rolname = 'app_runtime'
    AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication);
  ```

  本机测试栈（PostgreSQL 17）按上面的建角色语句建出来是这样；云端的管理角色建出来是否一样没有验证。有结果行时 API 会拒绝启动（见“数据库不可用和运行角色不安全时的表现与日志”），先收回再启动。

录音只走一次性转写，服务端不保存音频（产品规则 R5），不需要音频 bucket，也没有录音清理定时任务。旧部署如曾创建私有 `exhibition-audio` bucket，应先在 Supabase 管理端确认对象已清空再删除 bucket；旧清理/清除脚本已移除，需要时从 Git 历史（提交 `5d21680` 及更早）取回。Auth 设置生产 Site URL 和允许的 `/auth/callback` 跳转地址；生产项目的跳转白名单只含精确 URL（不用 `*`/`**` 通配主机），在控制台单独维护，绝不从仓库的 `supabase/config.toml`（仅本地开发用）推送到云端项目。配置真实邮件服务，完成注册和找回密码投递实测。当前文档不代替实际云端配置验收。

**认证邮件和验证码（EA-SEC-06，上线前逐项核对）**：注册确认和找回密码只用邮件里的 6 位验证码。`supabase/config.toml` 只管本机栈，云端项目要在 Supabase 控制台设成同样的值：

- [ ] “Confirm signup”和“Reset password”两个邮件模板的主题和正文，换成 `supabase/config.toml` 里的主题和 `supabase/templates/confirmation.html`、`recovery.html` 的内容。正文只能有 `{{ .Token }}`，不能有 `{{ .ConfirmationURL }}`、`{{ .TokenHash }}` 或任何链接：链接和验证码共用一个凭证，邮件应用预先打开链接会让验证码失效，链接还会把登录凭证放进地址栏。
- [ ] **必须：邮箱确认（“Confirm email”）保持开启。** 核对方法：用一个已经有确认过账号的邮箱再注册一次，应当返回 200，不能是 422。返回 422 说明确认被关掉了：注册不用验证码就能登录，还会直接告诉别人这个邮箱注册过。
- [ ] 邮件验证码有效期 600 秒，长度 6 位。
- [ ] 同一用户两次发信的最短间隔 60 秒（页面按 60 秒倒计时；本机是 1 秒，只为测试）。
- [ ] **必须：在云端项目上实际试到一次 429。** 提交验证码的次数限制（“Token verifications”）保持开启；本机栈上这项限制不生效，仓库里的测试用的是替身回答。做法：用测试账号的邮箱反复提交错误的验证码，直到返回 429，页面应显示“试得太频繁了”。然后把下面三项的实测结果写进[开发记录](../docs/开发记录.md)：
  - 按客户端地址还是按账号限制：429 之后，在同一网络换一个账号再试，再换一个网络用原来的账号试。同一网络都被拒绝、换网络就可以，是按地址。试点阶段接受按地址限制。
  - 试了多少次出现 429（同时记下控制台里“Rate Limits”的设置值；Supabase 各页文档写的默认值不一致，以控制台和实测为准）。
  - 429 持续多久：过多长时间才能再提交。
- [ ] 用真实邮箱各走一遍注册和找回密码，确认收到的邮件里没有链接。
- [ ] **改密码要求最近登录过（EA-CLOUD-03）**：打开“改密码时要求重新验证”（Supabase 文档 [Require reauthentication when changing password](https://supabase.com/docs/guides/auth/password-security#require-reauthentication-when-changing-password)），和本机的 `supabase/config.toml` 一致：`[auth.email]` 下 `secure_password_change = true`（[CLI 配置文档](https://supabase.com/docs/guides/local-development/cli/config)的 `auth.email.secure_password_change`）。
  - 作用：会话建立超过 24 小时后改密码，认证服务回 400 `reauthentication_needed`，要先重新验证。页面只在刚输对找回密码验证码之后改密码，那时的会话是新的，所以注册、登录、找回密码的页面流程都不变。
  - 控制台里这个开关叫什么、在哪一页，没有核对过（文档只说在项目的 Auth 设置里）；设好以后把位置补到这里。
  - 云端没法把会话拨到 24 小时以前，所以这一项在云端只能核对开关本身；行为由 `backend/tests/test_password_reset_sessions.py` 在本机栈上守住。
- 重设密码后，这个账号在别的设备上的会话立刻失效（下一个请求 401，刷新失败），那些设备要重新登录。这是认证服务自己做的，不需要配置；同一个测试文件守住（本机栈 GoTrue v2.196.0 实测，云端版本可能不同，没有验证）。
- 本机栈：合并 EA-CLOUD-03（`supabase/config.toml` 的 `secure_password_change = true`）之后，正在运行的本地服务必须先停止再启动，新的认证设置才会生效（不停止、只再启动一次不够），数据不会丢：在项目根目录执行 `npm.cmd run infra:stop` 再运行 `scripts/start-infra.ps1`，或者直接运行 `scripts/start-infra.ps1 -Restart`。

**删除用户**（EA-CLOUD-05，[ADR 0014](../docs/adr/0014-团队数据空间与成员权限.md)“删除用户”）：有人要求删除账号时用 `scripts/delete-user.py`。**不要**在 Supabase 管理后台删除用户，不要改外键，也不要在生产库上手工执行 SQL。曾经加入过团队的用户在管理后台直接删除会报外键错误（`team_members_user_id_fkey`），这是有意的：外键阻止绕过删除流程。脚本只在本机测试栈上验证过（认证服务 gotrue v2.196.0），还没有在云端项目上运行过；第一次在云端运行之前，先用一个测试账号完整走一遍（预览、执行、核对），把输出发回开发和架构师；没问题再处理真实用户。

运行之前逐项确认：

- [ ] 数据库已经迁移到 `tb0014`（已删除的账号显示成“已删除的用户”）。脚本会核对，不是这个修订号就拒绝。上线顺序：先跑迁移，成功后立刻把 API 换成同一版本。两步之间 `/ready` 返回 503，因为程序期望的修订号和库里的不一致（见下面“先迁移，成功后再启动服务”）。
- [ ] **请本人在用过的每一台手机、每一个浏览器上退出登录。** 脚本够不着手机：手机上还没上传的内容只有本人退出登录才会清掉，否则留到 7 天、30 天的上限。
- [ ] 他是团队唯一的成员时，团队和里面全部客户会一起删掉：先提醒本人导出 Excel。
- [ ] 他是团队唯一的管理员、团队里还有别的成员时，脚本会拒绝：先请他在应用里把另一位成员升为管理员。
- [ ] 他是管理员时，确认团队里另一位管理员现在能正常登录。脚本只看成员表，看不出那位管理员的账号还能不能用；不能用的话，删完以后团队就没有能登录的管理员了。
- [ ] 提出删除的人确实是账号本人。这一步是人工流程，脚本不检查。

在服务器的 `deploy/` 目录运行。维护容器的镜像里没有 `scripts/`，所以把这一个文件只读挂进去；镜像和仓库要是同一个版本：

```bash
read -rs SUPABASE_SERVICE_ROLE_KEY && export SUPABASE_SERVICE_ROLE_KEY   # 粘贴管理密钥，不回显
run() {
  docker compose --profile maintenance run --rm -e SUPABASE_SERVICE_ROLE_KEY \
    -v "$PWD/../scripts/delete-user.py:/ops/delete-user.py:ro" \
    maintenance python /ops/delete-user.py "$@"
}
run --user-id <用户编号> --email <邮箱>             # 1. 预览，什么都不改
run --user-id <用户编号> --email <邮箱> --execute   # 2. 执行
run --user-id <用户编号> --email <邮箱> --verify    # 3. 需要时单独再核对一次，什么都不改
unset SUPABASE_SERVICE_ROLE_KEY
```

- **密钥**：脚本只从环境变量读三个值，不接受命令行参数，不读 `.env` 文件，不打印。`MIGRATION_DATABASE_URL` 和 `SUPABASE_URL` 来自 `.env.maintenance`；`SUPABASE_SERVICE_ROLE_KEY`（Supabase 的管理密钥）只在运行时从当前终端传入，不要写进任何 `.env` 文件。`.env.api` 里绝不能有它，API 进程不使用管理密钥。`SUPABASE_URL` 必须是 `https://<项目编号>.supabase.co`，不能用自定义域名。`MIGRATION_DATABASE_URL` 必须写明端口（不读 `PGPORT`），密码里的特殊字符（`@ : / ? # %` 等）要按百分号编码，问号后面只接受 `sslmode`、`sslrootcert`、`connect_timeout`、`application_name`。报错只写变量名或异常类型，不写原文。设置了 `PGHOSTADDR`、`PGSERVICE`、`PGSERVICEFILE` 或 `PGOPTIONS` 时脚本拒绝运行。请求不读代理变量（见下面“对外 HTTP 请求和代理”）。
- **认人**：必须同时给用户编号和邮箱，两者对上同一个账号才继续；一次只处理一个人，不接受名单和通配符。
- **同一个项目**：数据库和认证服务必须属于同一个 Supabase 项目，认不出来也拒绝。连接之前先比两个地址里的项目编号：直连和专用连接池在主机名里（`db.<项目编号>.supabase.co`），共享连接池在用户名里（`postgres.<项目编号>`，主机 `*.pooler.supabase.com`）。连上之后再比这个账号在两边的邮箱和建立时间。两个地址都是 `127.0.0.1` 或 `[::1]`（本机测试栈）时没有项目编号，只做后一项；所以两个本机栈如果一个是另一个逐字节的副本，脚本分不出来（只限本机，云端由项目编号拦住）。
- **预览**（默认）列出：账号建立时间、最近登录、所在团队和角色、团队在职人数、要转交几条随手记给谁、会不会删团队。不显示客户内容。
- **执行**（`--execute`）：要再输入一遍邮箱；要删团队时再输入一遍团队名。团队名里有换行、看不见的字符或反斜杠时，预览显示成转义（例如换行是 `\n`），确认时照显示的写法输入。数据库部分在一个事务里完成，提交之后才软删除登录账号。
- **数据库用迁移角色连接**：它必须能绕过 RLS（Supabase 的 `postgres` 角色可以）。不能绕过时脚本拒绝，因为那样它在业务表里一行都看不到。

删掉的：个人资料（姓名、邮件签名、发件人姓名）、他的偏好（上次选的展会）和上传回执；登录账号软删除（邮箱换成一串哈希、密码清空、附加资料清空、全部登录会话结束，原来的登录令牌立刻失效）。同一个邮箱之后可以重新注册，得到的是一个空的新账号。

留下的：

- 他录入的客户和记录。它们属于团队，录入人显示成“已删除的用户”。
- 没分配的随手记，转给团队里最早加入的在职管理员。
- 成员行（标成已移除）和用户编号：历史记录靠它找到录入人，所以账号只能软删除。
- 团队名。注册时自动取的团队名里带着建团队的人的邮箱前缀，删除不会改它；应用里现在也没有改团队名的地方。
- 他建的邀请链接。和“移除成员”一样，链接属于团队，他被删除以后仍然有效，直到 7 天到期。不想让它继续有效时，请管理员在应用的团队页点“生成新链接”（旧链接立刻失效）或“作废现有链接”。
- 认证服务的审计日志（删除时会记下邮箱原文；云端保留多久没有验证）、数据库备份里的旧数据（到备份过期为止）、他手机上没上传的内容、已经发给模型服务商的录音、照片和文字。这些脚本都删不了。

结束时脚本自动核对并输出一份摘要，只含用户编号、时间和各项条数，**请保存留档**。核对的内容：没有在职成员行、个人资料、偏好、回执；没有他名下未分配的随手记；被删的团队没有留下任何行；账号有删除时间、邮箱不是原文、没有密码、没有登录会话。删了团队时输出里有一行团队编号，单独核对时加 `--deleted-team-id <团队编号>`。

退出码：`0` 成功；`1` 没有做完或核对没有通过；`2` 参数或环境变量不对，包括两个地址不是同一个项目（不用连接就能判断，还没有连接任何地方；写法对、但密码或密钥不被接受时是 `1`；`sslmode`、`sslrootcert`、`connect_timeout` 的值写错也是 `1`，只显示异常类型）；`3` 拒绝（编号和邮箱对不上、唯一管理员、确认输入不一致、角色或修订号不对），拒绝时什么都没改。

出了问题怎么办：

- **退出码 1，提示“超时”**：数据库在上限内没有回应，或者一直等不到锁。提示里写着停在哪一步、改了没有、要不要先等几秒再重跑。写“什么都没改”时事务没有提交；写“数据库部分已经提交”或“删除已经做完”时照提示做。都可以原样再运行一次。
  - 为什么要等：断网时数据库不知道脚本已经停下，旧会话还拿着这个团队的锁，空闲 10 秒后才由数据库断开、放开锁。没等就重跑也没有坏处：重跑时等锁最多 15 秒，一般等得到；等不到就再提示一次超时，什么都不改。
  - 例外：正在删除整个团队时脚本被强行结束（例如关掉终端窗口）或断网，数据库可能要等那条删除语句执行完才发现，最多 10 分钟。这期间重跑会停在“锁住团队和成员”，什么都不改；过后再跑。
  - 平时一直停在“锁住团队和成员”，说明有别的操作占着这个团队，等它做完再试。
- **想中途停下**：按 Ctrl+C。退出码 1，提示“已中断”、改了没有、等几秒再重跑（那一步的语句上限加 10 秒：断网时数据库可能还在执行那条语句）。提交之前中断，什么都没改。
- **退出码 1，提示“软删除账号失败”**：数据库部分已经做完，账号还没删，这时他还能登录。原样再运行一次 `--execute`。他没有再打开过应用时，脚本只补账号那一步；他打开过应用时，应用已经自动给他建了一个新团队，脚本会要求输入新团队的名字，输入后连这个团队一起删掉。
- **退出码 1，提示“没有收到数据库提交的结果”或“没有收到软删除账号的结果”**：连接在那一刻断了，不确定做没做。可以先用 `--verify` 看：“在职成员行”是 0 就是数据库部分做完了，是 1 就是没做。不看也行：原样再运行一次 `--execute`，脚本按现在的状态核对并补完。
- **核对“在职成员行”没有通过**：数据库提交和账号删除之间有几秒空档，他在这段时间里打开过应用，应用自动建了新团队。处理同上：再运行一次 `--execute`，输入新团队的名字。
- 对已经删完的人再运行一次：不问确认，不改任何东西，只核对。

每一步的上限（EA-CLOUD-07，写在脚本开头的常量里，不是环境变量）。只限制每一步，没有总时长的上限：很慢但能用的连接不会被切断。预览、执行、核对三种模式都一样。

| 哪一步 | 上限 |
|---|---|
| 建立连接 | 15 秒；`MIGRATION_DATABASE_URL` 里写 `connect_timeout` 可以改，最多 60 秒 |
| 一条普通语句（预览和核对的每一条都是） | 5 秒，由数据库取消；里面等锁的时间也算，所以预览遇到锁最多等 5 秒 |
| 锁住团队和成员（执行时） | 每个锁等 15 秒；整条语句 20 秒 |
| 删除整个团队 | 10 分钟，其中等一个锁最多 15 秒。外键级联要删掉团队的全部数据，客户越多越慢（本机实测 1 万客户 21 秒、3 万客户 240 秒），开始前脚本会打印一行说明。这一步反复超时就联系开发，不要手工执行 SQL |
| 数据库完全不回应 | 脚本比语句的上限多等 3 秒就放弃并断开：普通语句 8 秒，锁住团队和成员 23 秒，删除整个团队 10 分 3 秒，提交 8 秒 |
| 一个认证请求（查账号、软删除账号各一个） | 30 秒，从发出到收完回答，对方一点一点地回答也算 |
| 按 Ctrl+C 之后 | 请数据库取消正在执行的语句，最多 2 秒，然后退出 |
| 脚本已经放弃、数据库还不知道 | 会话空闲 10 秒后数据库断开连接、回滚、放开锁 |

没有做的：软删除保留用户编号和邮箱哈希，是否满足个人数据删除的法律要求，仍待确认（ADR 0014）。

### 对外 HTTP 请求和代理

API、web 和网关转发都不使用 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`。服务器访问外部模型必须经代理时，只设 `.env.api` 的 `PROVIDER_HTTP_PROXY`，再重建 API 容器。

| 客户端 | 携带的内容 | 代理 |
|---|---|---|
| 核对登录令牌（Supabase Auth `/auth/v1/user`） | 用户令牌、公开 key | 永远不走 |
| 转写：百炼 Fun-ASR、Groq | 供应商密钥、录音 | 只看 `PROVIDER_HTTP_PROXY` |
| 文字整理和摘要：DeepSeek、OpenRouter | 供应商密钥、客户原文 | 只看 `PROVIDER_HTTP_PROXY` |
| 文字整理和摘要：Ollama（自己的服务器） | 客户原文 | 永远不走 |
| Next.js 把 `/api/v1` 转发给 API | 用户令牌 | 永远不走 |
| 网关（Caddy）把请求转发给 API 和 web；局域网配置还转发 `/auth/v1` | 用户令牌、记录内容、上传的录音；局域网配置还有登录邮箱和口令 | 永远不走 |

**升级注意（EA-SEC-07 起）**：以前靠系统代理（`HTTP_PROXY` 等变量，或 Windows 的代理设置）访问模型服务的机器，升级后必须设置 `PROVIDER_HTTP_PROXY`：服务器写在 `deploy/.env.api`，开发机写在 `backend/.env`，然后重建或重启 API。

没有设置时的现象：能登录，也能保存记录，但录音等很久后显示“转写失败”，文字整理等很久后显示“整理失败”，重试也一样。页面不会提示和代理有关。错误码通常是 `TRANSCRIPTION_TIMEOUT` 和 `PROVIDER_UNAVAILABLE`。这时看 API 启动日志：`outbound_http purpose=provider proxy=off` 表示没有设置代理。本机 Whisper 和 Ollama 不受影响。

- 格式：`http://主机:端口` 或 `https://主机:端口`，可以带 `用户:密码@`，其中的特殊字符要 URL 编码。空值表示不走代理；格式不对时 API 拒绝启动，报错不显示地址。
- `deploy/compose.yaml` 用 `env_file` 把 `.env.api` 的全部变量传给 API。不要在 `environment:` 里再写一次 `PROVIDER_HTTP_PROXY`，那里的空值会盖住 `.env.api`。
- 供应商都是 HTTPS，正常的代理只看到主机名，看不到密钥和内容。API 也不读 `SSL_CERT_FILE`、`SSL_CERT_DIR`，所以会解开 HTTPS、换用自签证书的代理不能用，请求会失败。
- 启动日志每种用途一行，只写开或关：`outbound_http purpose=auth proxy=off`、`purpose=own_server`、`purpose=provider`。
- web 容器不要设置 `NODE_USE_ENV_PROXY`，也不要用 `--use-env-proxy`，守卫测试会拦。QA 2026-12-31 在本机模拟环境实测（EA-CLOUD-04，Next 16.4.6、Node v24.24.0）：设了开关，`/api/v1` 的转发也不走代理，令牌没有经过代理。这靠的是 Next 这个版本的内部实现，不是它承诺的行为，所以规则和守卫保留，**升级 Next 或 Node 后要重测**。
- 设了 `NODE_USE_ENV_PROXY` 而且容器里有 `HTTP_PROXY` 时，web 容器的健康检查会走代理，容器变成 unhealthy（请求不带令牌）。

**网关（EA-CLOUD-04）**：Caddy 的 `reverse_proxy` 默认会读容器里的 `HTTP_PROXY`/`http_proxy`，把转发给 API 和 web 的每个请求明文交给那个代理。所以 `deploy/Caddyfile` 和 `Caddyfile.lan` 的每个 `reverse_proxy` 都写了 `transport http { network_proxy none }`（[Caddy reverse_proxy 文档](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)：`none` 忽略这些环境变量）。新加 `reverse_proxy` 时必须照写；`scripts/test-lan-gateway.py`（CI 的 lan-gateway 任务）和 `backend/tests/test_outbound_guard.py` 对两份文件运行 `caddy adapt`，逐个检查解析出的配置，漏写会失败。不要改用 Compose 里的 `NO_PROXY` 或空的 `HTTP_PROXY` 来解决。

改完以后网关里还跟着代理变量走的（QA 实测，断网网络、域名站点、观察 100 秒）：只有申请证书的请求，`CONNECT` 到 Let's Encrypt 的两个主机名（`acme-v02.api.letsencrypt.org`、`acme-staging-v02.api.letsencrypt.org`），不带令牌。诱饵代理回 502，申请停在第一步，后面的步骤没有观察到。

API 容器的健康检查（Compose 里的 `python -c`）也改成不读代理变量：以前它用 `urllib.request.urlopen`，容器里有 `HTTP_PROXY` 时会去找代理，容器变成 unhealthy，web 和网关不启动。

**Docker 客户端的代理设置会进容器**：部署主机的 Docker 客户端配置（`~/.docker/config.json` 的 `proxies`）会把 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY` 和它们的小写共 6 个变量注入 api、web、gateway 和 maintenance 容器；`docker exec` 不注入。运行 `docker compose` 的 shell 里的变量和 Docker 守护进程的代理不进容器。（QA 2026-12-31 实测，Windows 上的 Docker Desktop 29.10.2；Linux Docker Engine 没有测。）在 EA-CLOUD-04 之前，这种主机原样部署的后果是：

- `noProxy` 含 `localhost,127.0.0.1`：部署成功，api 和 web 都 healthy，但经网关的每个请求都交给了代理，带用户令牌、记录内容和上传的录音，用户得到 502。
- `noProxy` 不含本机地址：API 的健康检查走代理，api 变成 unhealthy，web 和网关不启动，部署失败（没有泄露）。

现在网关写了 `network_proxy none`，QA 在同样的注入下实测诱饵代理收到 0 个连接；API 健康检查改后的写法也用 Docker 客户端注入重测过，`noProxy` 含和不含本机地址各一次，api 都是 healthy，诱饵代理收到 0 个连接（QA EA-QA-42）。

- [ ] **上线前在真实部署主机上核对**：部署完成后，给 gateway 和 api 容器设上指向一个自己能看日志的代理的 `HTTP_PROXY`、`http_proxy`（或配置 Docker 客户端的 `proxies`），发几个请求，确认代理没有收到任何请求、api 仍然 healthy；核对完去掉变量。以上实测都在本机模拟环境，没有在真实代理和 Linux 主机上做过。

数据库连接不是 HTTP，不在此表内。

## 构建、迁移、启动

在仓库根目录执行；Docker/Compose 已安装，以下会下载依赖和镜像：

```powershell
docker compose --env-file deploy/.env -f deploy/compose.yaml config --quiet
docker compose --env-file deploy/.env -f deploy/compose.yaml build api web
docker compose --env-file deploy/.env -f deploy/compose.yaml run --rm --no-deps maintenance
docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --wait api web gateway
```

先迁移，成功后再启动服务。API 在启动时、`/ready` 和每个新数据库连接上都核对迁移 revision 等于代码期望的 head（ADR 0014），所以部署顺序固定为“先迁移、再重启 API”：迁移完成到新 API 启动之间，旧进程新建的数据库连接会因 revision 不匹配被拒绝，相关请求返回 503，提示里写明数据库实际的修订号和程序需要的修订号（例如“数据库修订号为 tb0011，程序需要 tb0012”）；单机部署下这是预期的短暂中断，重启新版本后恢复。

**连接池里已有的连接不会重新检查。** 角色和 revision 只在三个时刻核对：API 启动时、每次请求 `/ready` 时、连接池每次新建物理连接时。API 运行期间数据库被迁移（或运行账号的属性被改）之后，池里原有的连接照常被业务请求使用，直到它们被回收或 API 重启——这段时间旧代码在新结构上运行，`/ready` 却已经返回 503（它每次都重新查）。所以：迁移之后必须重启 API，不能只等它“自己恢复”；`/ready` 返回 503 而业务接口还在响应时，不代表服务正常，按上面的顺序重启。给已有连接加定期复查（每次取连接多一次查询）没有做，原因和取舍见技术方案第 13 节。生产迁移前须有经过验证的备份，当前尚未做云端恢复演练。迁移不是 API 启动的隐式副作用，不给 HTTP 进程管理连接。

SITE_ADDRESS 填真实域名，A/AAAA 记录指向服务器，80/443 可达，Caddy 数据卷持久保存。满足条件后 Caddy 自动申请、续期并将 HTTP 重定向 HTTPS；当前没有验证实际证书签发。依据：[Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)。不要执行带 `-v` 的 down 来清除证书卷。

API 的 `/api/v1/health` 只证明进程存活；`/api/v1/ready` 在三秒内检查受限数据库连接、运行角色（超级用户、BYPASSRLS、app 表 owner、可建角色、可建库、可做复制、是任何角色的成员，命中任何一项就返回 503，API 启动时也会拒绝启动）、数据库迁移 revision（不是代码期望的 head 时同样返回 503 并拒绝启动，响应里写明“数据库修订号为 X，程序需要 Y”，所以必须先迁移再启动；期望值是 `backend/src/app/shared/infrastructure/role_check.py` 的 `EXPECTED_SCHEMA_REVISION`）和团队基线表可查询，不读取客户行。不配置数据库/连接失败/尚未迁移时返回 503；成功不代表 Auth、Storage、模型或所有数据库结构都已验收。请用两个账号执行真实业务隔离与录音全流程。

### 数据库不可用和运行角色不安全时的表现与日志

业务接口在下面几种情况都返回 503 `SERVICE_UNAVAILABLE`（可重试），不是 500；原因只写在 API 日志里，用响应里的 `request_id` 找到对应的行。例外：登录服务也连不上时（例如登录服务和业务库是同一个库、整个停掉），503 是核对登录令牌那一步返回的，请求还没用到数据库，API 日志里没有下面这些原因行，只有那一次请求的 `status=503`：

| 情况 | 日志行 | 处理 |
| --- | --- | --- |
| 连不上数据库（数据库重启、网络断开、数据库那一侧的连接数已满、连接用到一半断开） | `database_unreachable request_id=… exception_type=…`（只有异常类型，不带主机、端口和密码） | 检查数据库和网络；恢复后 API 自己重连，不用重启 |
| 数据库不回应（连接没有断，只是没有回音；云上经过负载均衡或防火墙时会出现） | 同一行，`exception_type=TimeoutError`：建连接 5 秒没连上，或一条语句（含取连接时的探测）等了 8 秒没有回应 | 同上。这样的请求最长约 18 秒后得到 503。完全没有回音时约 13 秒（等 8 秒、丢掉旧连接、再等 5 秒建不上新连接）；新连接能登录、登录之后才没有回音时最慢，实测 16–18 秒（EA-QA-43，20 个并发；Product Owner 接受） |
| 一条语句超过 5 秒，被数据库取消 | 同一行，`exception_type=QueryCanceledError` | 偶尔一条：多半是等别的事务的锁，重试即可。持续出现：数据库慢或被锁住，查数据库；上限写在 `backend/src/app/shared/infrastructure/db_availability.py` 的 `DatabaseTimeouts`，要改先实测再找开发 |
| 一个事务开着、超过 30 秒没有执行语句，被数据库断开连接（事务回滚，它拿着的锁放开） | 同一行，`exception_type=InterfaceError` 或 `Error`；数据库自己的日志里写着 `idle-in-transaction timeout` | 偶尔一条：重试即可，没有写进一半的数据。API 放弃了的请求留下的锁也靠它放开，这时 API 日志里没有新的行。持续出现：多半是 API 的机器太忙，例如几个人同时导出大展会，报给开发 |
| API 自己的连接池排满（全部 15 条连接都被占着，请求等了 5 秒没等到空位） | 同一行，`exception_type=PoolTimeout` | 数据库这时可能是好的。看同一时间有没有上面两行：有，就是数据库慢或不回应把连接占住了，按那两行处理；没有，是同时进来的请求超过了一个进程的连接数，报给开发，不要靠多开 API 进程解决（见“进程和实例数量”） |
| 运行角色不安全（能绕过 RLS，或带着不该有的属性、成员关系） | `database_not_servable request_id=… reason=unsafe_role flags=bypassrls role='…'`（`flags` 是 `superuser`、`bypassrls`、`table_owner`、`createrole`、`createdb`、`replication`、`role_member` 中命中的几项，用 `+` 连起来；`role_member` 表示它是某个角色的成员；`role` 是数据库报告的当前角色名） | 见下一段；后四项用 `ALTER ROLE app_runtime NOCREATEROLE`（`NOCREATEDB`、`NOREPLICATION`）或 `REVOKE <角色> FROM app_runtime` 收回 |
| 库的迁移 revision 不是程序期望的 | `database_not_servable request_id=… reason=stale_schema detail='…'`；这一种响应里也写明原因：“数据库结构与程序版本不一致：数据库修订号为 X，程序需要 Y。” | 库比程序旧：先迁移再重启 API。库比程序新（退回了旧版本的程序）：见“更新与恢复” |

`/ready` 因为运行角色不安全或库的迁移 revision 不对而失败时，对应的日志是 `readiness_failed reason=…`，内容相同；连不上数据库、数据库不回应或语句超时时 `/ready` 只返回 503（它自己最多等 3 秒：数据库不回应时实测 3.0–3.1 秒返回，占用的连接随即丢掉，不会占住连接池的位置），不写这一行，也不写别的原因行。revision 不对时 `/ready` 的响应和业务接口是同一句话（“数据库修订号为 X，程序需要 Y”），不用翻日志就知道是没迁移还是程序版本不对；运行角色不安全时响应只有通用的那一句，不带角色名和原因。

**已知限制（Product Owner 2026-12-31 接受）**：

- 连接反复抖动时，少数请求会得到 500：新连接刚通过探测又马上断开就会这样，下一次请求恢复正常。数据库重启或被强制停掉不会造成 500，只有 503。
- 大展会尽量不要几个人同时导出：同时导出几份几千位客户的展会，会让别人的正常请求变成 503，重试即可。

**运行期间运行角色被误授 BYPASSRLS（或变成超级用户、表 owner，或得到上表 `flags` 里的其他任何一项）时，被拒绝的只有新建立的连接。** 角色只在 API 启动、`/ready` 和连接池建立新连接时检查；已经在连接池里的连接不会再查，而 PostgreSQL 对这些属性是每条语句按当时的角色判断的，所以这些连接会继续提供服务，并且团队隔离（RLS）在它们上面已经失效（应用自己的查询仍按团队筛选，但数据库这道防线没有了）。`/ready` 每次都重新检查，会立刻变成 503。所以：把 `/ready` 接到监控上；一旦看到 `reason=unsafe_role`，先收回属性（`ALTER ROLE app_runtime NOBYPASSRLS` 等），再**重启 API**（丢掉旧连接），然后按日志时间核对这段时间的访问。理由和测试见 [ADR 0014](../docs/adr/0014-团队数据空间与成员权限.md) 的“运行角色自检绑定到建连”。

### 资料格式损坏的客户

数据库只保证客户的已确认资料和草稿“是 JSON 对象”，字段清单由程序校验。如果某个客户已保存的资料不符合字段清单（例如有人绕过程序直接改了库），表现是：

- 修改已确认资料、整理、写跟进邮件返回 409 `STORED_DATA_INVALID`（“这个客户已保存的资料格式不正确……请联系管理员处理”），整理显示“整理失败”，重试结果相同；
- 导出 Excel 时跳过这一行，响应头 `X-Export-Skipped-Rows` 给出跳过的行数，API 日志只记客户 ID 和错误类型；
- 客户仍出现在列表里，详情能打开。

**应用里没有修复入口，只能删除这个客户，而且只有它的创建人（第一个录入的人）或团队管理员能删**（`DELETE /api/v1/leads/{id}`，界面上是客户详情里的删除；其他成员得到 403 `FORBIDDEN_NOT_CREATOR`）。创建人已被移出团队时，由管理员删除。删除会连同这个客户的记录和草稿一起删掉、不能恢复，所以先把详情页里还看得到的内容抄下来，删除后重新录入。不要用迁移账号直接改 `confirmed_data` 来“修”：字段清单只在程序里（`LeadFieldsV1`），手改容易再次写坏，也绕过了版本号和确认记录。

```powershell
docker compose --env-file deploy/.env -f deploy/compose.yaml ps
docker compose --env-file deploy/.env -f deploy/compose.yaml logs --tail 100 api web gateway
```

API 自定义请求日志只记录 request_id、方法、状态和耗时，容器关闭 uvicorn access log，避免默认记录带查询参数的 URL。网关未启用访问日志。未知异常日志仍可能包含技术异常，生产日志访问应受控；按账号的次数限制目前有邀请接口、转写和跟进邮件，名片识别随 EA-09 的路由接上；完整 run_id 关联日志未实现。

## 无凭证的本地镜像冒烟

冒烟只验证 Linux 运行与网关，不访问 Supabase、不调用模型、不签发证书：

```powershell
docker build -t exhibition-leads-api:local -f backend/Dockerfile backend
docker build -t exhibition-leads-web:local --build-arg NEXT_PUBLIC_SUPABASE_URL=https://deployment-test.invalid --build-arg NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=public-placeholder -f apps/web/Dockerfile apps/web
python scripts/smoke-containers.py
```

脚本用随机 Compose 项目和仅本机随机 HTTP 端口启动，检查登录页、同域 API、未登录拒绝、就绪 503、开发页 404 和 Linux PyAV 子进程解码；另有两组用真实 `deploy/Caddyfile` 的检查，全程约 3 分半钟：

- 网关超时三格（EA-CLOUD-02）：每秒 1 KiB 的慢速上传在 150 秒被切断；约 1 MiB/s 的 10 MB 上传完整通过；被限流的上传收到 429、`Retry-After` 和 `RATE_LIMITED`，连接没有断。冒烟栈没有数据库，没用完次数时 API 不读请求体就回 503，所以三格都先把转写次数用完，走“读完请求体再回 429”这条路：“通过”指请求体完整到达 API、回答原样回来，不是转写成功。
- 代理变量（EA-CLOUD-04）：`compose.smoke.yaml` 给 api 和 gateway 设了 `HTTP_PROXY`、`http_proxy`（没有 `NO_PROXY`），指向只记录、不转发的诱饵代理；诱饵必须收到 0 个请求，最后在两个容器里各用一个会读代理变量的客户端作对照。

`compose.smoke.yaml` 里的 `decoy`（诱饵代理）和 `auth-stub`（登录服务替身，任何令牌都回答同一个虚构用户）不发布宿主机端口。finally 只删除本次项目的容器、网络和临时卷，不触碰生产证书卷。进程被强制终止可能留下带 exhibition-smoke- 前缀的容器，应核对项目名后清理。该 web 镜像包含虚构公开配置，上线前必须用真实公开配置重新构建；HTTP 冒烟不能替代 HTTPS 手机麦克风测试。

生产依赖由 backend/uv.lock 导出 `requirements.lock`，不包含 pytest/Ruff 等开发依赖。依赖变化后同步执行（orjson 已在 pyproject `[tool.uv]` 中排除，导出结果不含它；Dockerfile 以 `--no-deps` 安装，防止 pip 补装）：

```powershell
Set-Location backend
python -m uv export --frozen --no-dev --format requirements-txt --no-emit-project --output-file requirements.lock --quiet
```

## 更新与恢复

新版本使用不同 IMAGE_TAG，构建/保存好旧镜像再执行迁移和 up。备份需覆盖业务数据库、Auth 及 Storage 对象，证书卷只用于恢复网关；具体生产备份方案与恢复演练仍待托管环境确定。

**新旧程序各只认自己的修订号，没有兼容窗口。** 每个版本的程序只接受数据库正好是它期望的那一个迁移修订号（`role_check.py` 的 `EXPECTED_SCHEMA_REVISION`）：库旧了不行，库新了也不行。不一致时 API 拒绝启动，已经在运行的 API 的新连接和 `/ready` 返回 503，响应里写着“数据库修订号为 X，程序需要 Y”。

**更新的顺序：先迁移，再启动新版本。**

1. 备份数据库（迁移和下面的降级都可能需要它）。
2. 构建新镜像，保留旧镜像。
3. 执行迁移（上面的 `maintenance` 那一条）。从这一刻到新 API 启动，旧 API 的新连接会得到 503，这是预期的短暂中断。
4. 启动新版本（`up -d --wait api web gateway`），看 `/api/v1/ready` 返回 200。

**退回旧版本：先把数据库降一级，再启动旧镜像。** 只换回旧镜像不行：旧程序看到的是新的修订号，会拒绝启动。降级不会自动执行，要手工做，每次只降一级：

```powershell
docker compose --env-file deploy/.env -f deploy/compose.yaml stop api
docker compose --env-file deploy/.env -f deploy/compose.yaml run --rm --no-deps maintenance python -m alembic downgrade -1
```

这条命令用的是新镜像里的迁移文件（旧镜像里没有要撤销的那个迁移），所以在换回旧镜像之前执行。它没有在 Compose 或云端跑过；本机和 CI 里验证过的是迁移的降级再升级（`backend/tests/test_team_structure.py`、`test_delete_path_indexes.py`）。降级成功后把 IMAGE_TAG 换回旧值再 `up`，`/ready` 返回 200 才算退回成功。新版本跨了几个迁移就要降几次，每次降完用 `python -m alembic current` 核对。

**退回旧版本时，不要使用重置命令。** 旧程序看到更新的修订号时，启动日志和旧镜像里的 `alembic` 报错会建议运行 `reset-app-schema.py --yes`，并说这个库“来自更早的基线”。这时这个提示是错的：库不是更早，而是更新，要做的是上面的降级。重置会删掉应用的全部数据；这个脚本只接受本机的 54322 端口，碰不到云端的库，但照着做会走错方向。

**迁移带防丢数据限制时，降级会被拒绝，这时不能退回旧版本。** 有的迁移的降级会删掉新版本写进去的数据（新列、新表里的内容），这些迁移在降级时先检查，有会丢的数据就报错并停下，数据库保持在新的修订号。这时不要绕过检查（不要手改版本表、不要手工删列）：旧版本回不去，只能在新版本上修问题，或者从更新前的备份恢复整个数据库（会丢掉更新之后写入的全部数据，要 Product Owner 决定）。所以更新前先确认备份可用，更新后先在新版本上核对，再放用户进来。哪些迁移带这种限制要看各迁移文件的 `downgrade()`（`backend/alembic/versions/`；目前 tb0001、tb0002、tb0003、tb0006 有）。

参考：[Compose 启动依赖](https://docs.docker.com/compose/how-tos/startup-order/)、[Compose 生产部署](https://docs.docker.com/compose/how-tos/production/)。

## 进程和实例数量（上线前和扩容前核对）

- [ ] **API 恰好一个进程、一个实例**：`backend/Dockerfile` 只启动一个 uvicorn（不加 `--workers`），API 容器不加副本，也没有第二台机器同时运行 API。后台整理执行器（ADR 0017）和邀请、转写、跟进邮件接口的次数限制都在进程内存里，多一个进程次数就各算各的，限制等于失效。
- [ ] 要加进程或实例，先把次数移到数据库（需要迁移和架构师审阅），并重新评估执行器。
- [ ] 登录前按 IP 的限制由云端代理负责，和云端部署方案一起定；目前没有。

次数在 API 重启后清零，这是预期行为。

## 数据去向（服务商）什么时候可以改

数据去向指录音转写、文字整理、名片识别各发给谁，也就是 `STT_PROVIDER`、`AI_PROVIDER` 和名片识别的配置（服务商换了、境内外变了、换成或换掉本应用自己的服务器都算）。

- [ ] **展会期间不改数据去向。** 改之前核对所有团队的展会日期，没有正在举办的展会才改。
- [ ] **改之前，确认没有成员的手机上还有待上传的内容。下面两条路二选一，不要求两条都做：**
  - (a) 每位成员在自己用过的每台手机、每个浏览器上，用自己的账号登录、联网后看记录首页顶部的胶囊显示“已全部上传”。
    - 要在手机联网时看：断网时胶囊不管有没有内容都显示“离线”，必须联网后显示“已全部上传”才算。
    - 胶囊只数当前登录的账号在这台手机、这个浏览器里的内容。同一台手机上别的账号的内容、同一个人在另一台设备或另一个浏览器里的内容，它看不到，所以每个账号、每台设备、每个浏览器要分别看。
    - “已全部上传”只表示这台手机上没有等待上传的内容，不表示每一条都传上去了：被手机自动删除的内容不再计数。所以还要看“我的 › 这台手机 › 已删除的内容”，里面有的就是没有传上去的。退出登录会清空这份清单，要在退出之前看。
  - (b) 等满 30 天再改：从最后一条在旧说明下记下的内容起满 30 天（通常就是最后一场展会里最后一次记录之后），这期间团队不再记新内容。这条路是给联系不上某台手机时用的。手机上的内容最长保留 30 天，这是 owner 2026-12-22 定的硬上限。
- [ ] 上面做不到又必须改：先回到 Product Owner 决定，不自行处理。
- [ ] 改完后核对“我的 › 数据去向说明”里的写法和新配置一致。

原因（Product Owner 2026-12-30 接受这两个限制，见 [EA-08 技术提案](../docs/EA-08-本地暂存与同步-技术提案.md)第 15 节“已知限制”）：

- 换之前已经存在手机上、还没上传的内容，会在用户看到新的说明之前按新配置发出去。
- 换了以后，手机要在下一次录音或拍名片之前再出一次数据去向说明。应用一直开在前台、手机上又没有待上传内容时，新的说明要到第二次才出，第一次的那一条已经按新配置发出去。展会期间手机整天开着，所以这段时间不改。

## 模型供应商配置补充

API 的 `.env.api` 可设置 `AI_PROVIDER=openrouter|deepseek|ollama`；默认 OpenRouter。DeepSeek 官网使用独立 `DEEPSEEK_API_KEY`，Ollama 的 `OLLAMA_BASE_URL` 必须为容器可达的受信服务地址，生产 Compose 不自动部署 Ollama。修改配置后重新创建 API 容器使配置生效；源码更新需 build。切换时同步修改 `EXTRACTION_MODEL` 并清空或修改 `SUMMARY_MODEL`，不重算已有成功结果。详见[模型配置说明](../docs/学习笔记/09_模型供应商切换与本地Ollama.md)。

新语音入口要求 `.env.api` 设置 `STT_PROVIDER=local_whisper`；一次性转写不接受 Groq。必须先在部署主机准备 `Systran/faster-whisper-small` 模型目录，并在 Compose 的 `.env` 设置 `STT_LOCAL_MODEL_DIR` 为该目录。API 将其只读挂到 `/models/faster-whisper-small`，不会在请求期间下载模型。目录至少含 `model.bin`、`config.json`、`tokenizer.json`、`vocabulary.txt`；未准备好时需重新录制或改用文字。生产主机可运行仓库的 `experiments/faster-whisper-cpu/prepare_model.py` 下载固定修订号，再复制到部署目录。CPU 推理消耗内存和计算资源，按真实 1–3 分钟录音验证后再确定生产容量。详见[离线流程图](../docs/学习笔记/10_本地Whisper转写.html)。

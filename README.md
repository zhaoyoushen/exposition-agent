# Exposition Agent · AI 展会线索助手

把展会现场的零散交流整理成可核对、可追踪、可导出的客户线索。面向手机和 PC 网页：先保存原始记录，AI 提取结构化草稿，再由人工确认客户资料，最终导出 Excel。

> 当前处于 MVP 开发阶段。账号、展会、文字记录和客户确认已接入真实本地基础设施；录音采用一次性转写，默认本地模型，也可选百炼，不写入应用录音存储。DeepSeek 官网已通过固定虚构样例和一次 Docker 网页/数据库真实模型闭环；手机真机和生产部署尚未验收。

## 功能进度

| 功能 | 当前状态 |
|---|---|
| 注册、登录、密码找回 | 本地 Supabase Auth 与开发邮件验证通过 |
| 展会、公共笔记、客户历史 | PostgreSQL 持久化，用户隔离；公共记录可删除，客户归属显式选择 |
| AI 整理与人工确认 | 三种适配器及草稿确认已实现；DeepSeek 官网 32 条虚构提取样例及一次 Docker 网页建展、整理、确认、刷新和 Excel 闭环通过；长历史与 Ollama 本地性能待验收 |
| 客户增量与 Excel | 追加上下文、人工确认后更新资料、导出已确认客户 |
| 录音与转写 | 停止后一次性提交到所选适配器，默认本地 Whisper、可选百炼 Fun-ASR-Realtime；百炼有中间结果时预览识别草稿，完成后才可核对保存；不创建录音对象；真实展会录音效果待验收 |
| 历史摘要 | 超出最近窗口后分批压缩早期原文，保存覆盖范围/版本，失败降级；真实摘要质量待验收 |
| 部署准备 | Linux 镜像、Compose/Caddy、就绪探针已提供；公网部署待执行 |
| 后续工作 | 真实模型/转写/摘要验证、手机真机验收、生产部署 |

本地 CPU 语音识别的 [基准与模型准备](experiments/faster-whisper-cpu/README.md)已接入产品转写入口；[离线 HTML 流程图](docs/学习笔记/10_本地Whisper转写.html)解释实现。真实展会录音质量仍待验收。

## 技术栈与目录

前端使用 Next.js、React、TypeScript；后端使用 Python、FastAPI、Pydantic、SQLAlchemy/Alembic；AI 使用 LangChain，可选 OpenRouter、DeepSeek 官网或 Ollama；身份和数据库使用 Supabase。语音一次性转写（默认本地模型，可选百炼），服务端不保存录音，也不使用 Storage。后端采用模块化单体，业务用例与数据库、模型适配器分开，核心实现附中文说明与 .NET 类比。

```text
apps/web/       Next.js 页面、组件与浏览器测试
backend/        FastAPI、数据库迁移、业务模块与测试
docs/           技术方案、开发计划、交付记录、ADR 与学习笔记
scripts/        Windows 本地安装和启动脚本
deploy/         单机 Compose/Caddy、运行模板与部署说明
supabase/       本地基础设施配置
```

## 首次获取项目

准备部署时阅读 [容器部署说明](deploy/README.md)：前后端 Linux 镜像和无凭证本机冒烟已验证，公网 HTTPS、生产 Supabase、真实模型和手机验收仍待执行。健康接口 `/api/v1/health` 检查进程，`/api/v1/ready` 检查数据库连接及当前摘要表，不能代替业务验收。

已验证的开发平台是 **Windows + PowerShell**，需要 Python 3.13、Node.js 24、Docker Desktop（Linux 容器）和 Git；浏览器自动化测试使用 Microsoft Edge。`.tools/`、依赖和真实环境文件不随仓库分发。

```powershell
git clone https://github.com/zhaoyoushen/exposition-agent.git
Set-Location exposition-agent
```

首次克隆后，先按下文“从干净依赖开始安装”安装 Python、前端与根目录依赖，再按“现在启动”通过 Compose 初始化基础设施并启动前后端。启动命令默认使用当前终端的 Python；已有 Conda 环境可先激活，或通过 `-Python` 指定解释器路径。

## 数据与配置

- 环境模板：[后端](backend/.env.example)、[前端](apps/web/.env.example)。真实 `.env`、`.env.local`、密钥、日志、录音和数据库备份不提交。
- 本地初始化脚本生成开发配置；不要将后端数据库管理凭证或 Storage 服务密钥放入前端 `NEXT_PUBLIC_*`。
- 录音不写入 Storage、数据库或临时音频文件；旧录音存储与清理代码已移除（见下文“一次性录音转写”）。
- 仓库保留 npm、uv 和导出的 Python 依赖锁文件，以便复现开发环境。详细操作与当前限制见下文。

## 开发状态说明

当前实现 **M0/M1、M2 文字流程与 M3 客户追加/公共记录/滚动摘要代码**：账号、展会、原文持久化、公共记录删除与显式客户选择、LangChain/OpenRouter 适配器、草稿编辑/确认、客户内增量合并和 Excel。数据保存在本机 Docker PostgreSQL。M4 录音默认交给本地 Whisper 转写，也可配置百炼；人工核对后才保存文字，不保留应用录音对象。百炼已用示例音频完成真实调用和浏览器闭环；真实展会录音效果仍未验收。文字模型、长历史摘要和手机真机仍需更多实际场景验证。

验证结果与兼容性说明见[开发记录](docs/开发记录.md)。本地邮件进入开发收件箱，不发送到外部邮箱；云端部署和手机真机仍待后续验收。

## 已验证的开发环境

- Python 3.13.9，依赖由 uv 锁定；可使用已有 Conda 环境，**不要用 `uv sync` 清理共享 Anaconda base**。
- Node.js 24；项目安装脚本下载 24.21.0 到被忽略的 `.tools/`，启动脚本仅修改当前终端 PATH，也支持已有 Node.js 24。
- 本地基础设施使用 Docker Desktop 与项目锁定的 Supabase CLI。
- 仅健康联调页无需模型凭证和数据库；账号及业务流程需要本地 Supabase。AI 草稿还需配置 OpenRouter。

## 现在启动

### 推荐：Compose 运行前后端

安装下文依赖并打开 Docker Desktop 后，在根目录执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-compose.ps1 -Python python
```

这会初始化/迁移现有 Supabase 容器，再构建并后台启动根目录 `compose.yaml` 中的 `api` 和 `web`。网页默认访问 http://127.0.0.1:3000，Swagger 为 http://127.0.0.1:8000/docs，开发邮件仍在 http://127.0.0.1:54324。若 Windows 保留 3000 端口，在被 Git 忽略的 `.tools/compose.env` 增加 `WEB_PORT=3200` 并重新运行 Compose；当前这台电脑已设置为 http://127.0.0.1:3200。`start-compose.ps1` 会输出实际网页端口。此前通过两个终端启动服务时，先用 Ctrl+C 停止它们。

```powershell
docker compose --env-file .tools/compose.env ps
docker compose --env-file .tools/compose.env logs --tail 100 api web
docker compose --env-file .tools/compose.env down
```

`down` 只停止此 Compose 的前后端，Supabase 继续运行并保留数据；停止基础设施仍用 `npm.cmd run infra:stop`。修改代码后重新运行启动脚本，或执行 `docker compose --env-file .tools/compose.env up -d --build --wait`。当前使用构建镜像，没有源码热更新；前端运行生产构建，`/dev/*` 页面关闭。

`.tools/compose.env` 自动从现有本机配置生成，包含数据库连接，已被 Git 忽略，不要分享。容器访问 Supabase 使用 `host.docker.internal`，浏览器继续使用 `127.0.0.1`；脚本拒绝云端配置。这里只将前后端交给项目 Compose，Supabase 容器继续由现有 CLI 管理。公网部署使用独立的 `deploy/compose.yaml`。

### 手机真机：局域网 HTTPS

手机浏览器只在 HTTPS 下开放麦克风。**只在可信 Wi-Fi 上使用，绝不在展会现场或公共网络上使用**：本地 Supabase 使用公开的默认密码和密钥。手机和电脑连同一可信 Wi-Fi 后执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-lan-https.ps1 -Python python
```

脚本自动识别局域网 IP（或传 `-LanIp`），用 Caddy 本地 CA 在 `https://<局域网IP>:8443` 提供网页、API 和同域 Auth，并打印根证书下载地址 `http://<局域网IP>:8081/caddy-root.crt`。它是独立的 `exhibition-leads-lan` Compose 项目，不影响上面的 127.0.0.1 开发栈。手机首次需安装并信任根证书；不便安装证书时可加 `-Tunnel` 使用 Cloudflare 临时隧道（只用虚构数据）。启动前脚本检查本地 Supabase 端口是否暴露在局域网上，暴露且没有防火墙阻止规则时拒绝启动（处理办法见文档 2.1 节）；网关只放行登录需要的 `/auth/v1` 路径。隧道没有任何访问控制，会把整个应用公开到互联网，只在测试期间开启，用完立即 `-Down`。iOS/Android 证书安装与删除（必须核对指纹，测试后删除）、注意事项见[局域网 HTTPS 与证书](docs/真机测试/局域网HTTPS与证书.md)，真机日的完整步骤见[真机日操作手册](docs/真机测试/真机日操作手册.md)，测试项见 [EA-04 真机检查清单](docs/真机测试/EA-04真机探测清单.md)。手机上用密码登录，不需要修改 Supabase 跳转白名单。注册后不点确认邮件链接，在电脑上执行 `uv run --project backend python scripts/confirm-local-user.py --email <邮箱>` 把邮箱标记为已确认（只连本机 Supabase，不登录、不发邮件），详见同一文档第 2 节“注册、确认和找回密码”。

### 可选：宿主机运行前后端

完成下文依赖安装后，先打开 Docker Desktop，在项目根目录执行基础设施启动：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-infra.ps1 -Python python
```

脚本启动本地数据库、Auth、网关、邮件与 Storage，生成被 Git 忽略的环境文件，执行 Alembic 迁移。服务端不保存录音，不再创建音频 bucket。重复运行保留业务数据和已有本地运行密码；不会覆盖云端数据库配置。默认不启动 Studio 等未用服务。启动后再打开两个 PowerShell 终端运行前后端，用 `Ctrl+C` 停止。

需要重启本地服务时，在项目根目录执行 `npm.cmd run infra:stop` 再执行上述启动脚本（也可给启动脚本添加 `-Restart`）。普通 stop 保留数据，不要使用 reset 或删除卷。Data API 已关闭（`supabase/config.toml` 的 `[api] enabled = false`，EA-SEC-03）：不启动 PostgREST，`/rest/v1`、`/graphql/v1` 返回 503 `name resolution failed` 是正常的；这项改动之前启动的旧实例要重启一次才会生效。其他路径返回 `name resolution failed` 时，检查旧实例是否停用了启动列表中的服务。合并 EA-CLOUD-03（`supabase/config.toml` 的 `secure_password_change = true`）之后，正在运行的本地服务必须先停止再启动，新的认证设置才会生效（不停止、只再启动一次不够），数据不会丢：在项目根目录执行 `npm.cmd run infra:stop` 再运行 `scripts/start-infra.ps1`，或者直接运行 `scripts/start-infra.ps1 -Restart`。不要把 `.tools/infra-start.log` 或 Supabase status 完整输出发到聊天，它们可能包含本地凭证。

终端一：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-backend.ps1 -Python python
```

终端二：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-frontend.ps1
```

这里的 `ExecutionPolicy Bypass` 只作用于新开的脚本进程，不修改系统执行策略。

打开：

- 首页：http://127.0.0.1:3000（本机当前为 3200）
- 注册：http://127.0.0.1:3000/register（本机当前为 3200）
- 本地邮件收件箱：http://127.0.0.1:54324 （注册确认和找回密码的邮件里是 6 位验证码，10 分钟有效，回到原来的页面输入；邮件里没有链接，EA-SEC-06）
- 开发联调：http://127.0.0.1:3000/dev/health（本机当前为 3200）
- 后端 Swagger：http://127.0.0.1:8000/docs
- 后端健康接口：http://127.0.0.1:8000/api/v1/health

在联调页点击“检查连接”，应出现“后端连接成功”、服务端时间和请求 ID。停止终端一的后端，再点击“重新检查”，应出现连接失败提示；重启后可再次检查。

默认监听本机回环地址，适合电脑开发。窄屏布局可以用浏览器设备模拟器查看；本阶段不承诺手机真机访问或录音，后续真机录音需要可访问的 HTTPS 地址。

## 从干净依赖开始安装

首次克隆或依赖缺失时按以下步骤操作；已有完整依赖的开发目录可直接启动。

### Python

在能使用 Python 3.13 的 PowerShell 中运行；也可把 `python` 替换为所用解释器的完整路径：

```powershell
python --version
python -m pip install uv==0.12.13
Set-Location backend
python -m uv export --frozen --format requirements-txt --no-emit-project --output-file requirements-dev.lock --quiet
$projectPython = python -c "import sys; print(sys.executable)"
python -m uv pip install --python $projectPython --link-mode copy -r requirements-dev.lock
Set-Location ..
```

`uv.lock` 是唯一依赖锁定来源；`requirements-dev.lock` 是为现有 Conda 环境导出的安装文件，修改依赖后重新生成，不手改。`uv pip install` 会安装/更新项目所需包，不删除环境中所有无关包；共享环境中其它包的兼容性仍需留意。本项目暂固定 Pydantic 2.12.4，以兼容当前 Anaconda 的 pydantic-core 2.41.5。

运行不依赖 editable 安装：后端命令显式使用 `--app-dir src`，pytest 在配置中使用 `pythonpath = ["src"]`。

### Node.js 与前端

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-node.ps1
```

安装脚本从 nodejs.org 下载固定版本便携包并核对官方 SHA256。随后在一个临时脚本策略允许的终端中运行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
. .\scripts\use-local-node.ps1
Set-Location apps/web
npm.cmd ci
Set-Location ../..
npm.cmd ci
```

`npm.cmd` 避免 PowerShell 默认调用受脚本策略影响的 `npm.ps1`。如果已经有 Node.js 24，也可以直接使用自己的安装。

### 可选配置

M1 必须先运行上面的 `start-infra.ps1`。前端只持有 `NEXT_PUBLIC_SUPABASE_URL` 和可公开的 publishable key；后端 `DATABASE_URL` 使用受限 `app_runtime` 角色和 `postgresql+asyncpg` 驱动，`MIGRATION_DATABASE_URL` 使用独立迁移凭证和 `postgresql+psycopg`。环境示例列出具体变量，真实秘密不提交。Auth/数据库连接失败时业务请求报错，健康检查只表示 API 进程存活。

数据库结构由 `backend/alembic/versions` 中的迁移定义。拉取新代码后，在 `backend/` 执行 `python -m alembic upgrade head`：库的 revision 在当前迁移链上时按增量迁移升级。**基线规则**：EA-02a 把迁移链重置为团队基线 `tb0001`–`tb0003`（见 [ADR 0014](docs/adr/0014-团队数据空间与成员权限.md)），库的 revision 不在当前链上时（团队化之前的 `0001`–`0009`，或 **PR #9 分支任一提交建过的第一版团队基线 `t0001`–`t0003`**），升级会以非零退出码失败并提示重置；API 启动自检和 `/api/v1/ready` 也会拒绝 revision 不是当前 head（`tb0014`）的库。此时在仓库根目录执行一次 `uv run --project backend python scripts/reset-app-schema.py --yes`（只接受 127.0.0.1:54322，删除 app schema 后重新迁移，Auth 账号保留；下次打开应用时 `GET /api/v1/me` 自动建个人团队）。用 PR #9 的 `de6c8f7`、`aa21f42` 等提交（迁移 id 已是 `tb0001`–`tb0003`）建过的库在当前链上，直接执行 `alembic upgrade head` 会运行 `tb0004`，结构和权限与新库相同，**不需要重置**（已用这两个提交的真实代码建库验证）；只有 `t0001`–`t0003` 或 `0001`–`0009` 的库需要重置。**迁移不可修改规则**：迁移文件按提交冻结（以第一次出现在历史中的提交为准，包括注释和格式），新迁移要在一个提交里写完再推送，本地未推送的提交可以 amend/squash；结构或权限变化一律写新的 revision（例如 `tb0004_lock_public_schema` 收紧 public 权限，而不是改 `tb0003`）；包含迁移的分支推送后不改写历史，与 main 同步用 merge；CI 的 `scripts/check_migrations_immutable.py` 以 `base = merge-base(origin/main, HEAD)` 按提交历史检查：(a) `base` 中的迁移在 HEAD 中不变；(b) 本分支某提交引入（它所有父提交都没有）的迁移在 HEAD 中与引入时相同；(c) HEAD 中每个迁移都与 `base` 或某次引入相同；(d) `versions/` 下只能是模式 100644 的 `.py` 普通文件（符号链接、子模块、可执行位、其他扩展名都失败）——修改、删除、改名或在合并提交中夹带修改都会失败，失败信息写明首次提交的提交号；脚本还按键名检查 `alembic.ini`（`script_location` 固定、不能有 `version_locations`）且 `pyproject.toml` 不能有 `[tool.alembic]`；backend 测试 `tests/test_migration_load_set.py` 按生产方式运行 `python -m alembic upgrade head`，断言实际加载的迁移恰好是 HEAD 跟踪的 `versions/` 文件，调用点测试要求所有调用 alembic 的地方都正好是这条命令；`backend/alembic/versions.sha256` 和单元测试 `tests/test_migration_rules.py` 在本地提前发现改动；任何修改以下文件的 PR，必须先取得 Software Architect 的**书面**批准，PO 才做业务验收；没有书面批准不能合并：迁移检查脚本 `scripts/check_migrations_immutable.py` 及其测试 `backend/tests/test_migration_rules.py`（含测试使用的 `backend/alembic/versions.sha256`）；`backend/alembic/versions/`；Alembic 配置（`backend/alembic.ini`、`backend/alembic/env.py`、`backend/pyproject.toml` 的 `[tool.alembic]` 段）；调用 alembic 的地方（例如 `scripts/local_supabase.py`、`scripts/reset-app-schema.py`、`deploy/compose.yaml`）及实际加载集合测试；CI 工作流（`.github/workflows/`）；两个分支的迁移文件名或 revision id 撞车时按 `backend/alembic/README.md` 第 7 条处理（不改写历史，新 id 新开 PR）；迁移文件只能导入 alembic 和标准库。详见 [backend/alembic/README.md](backend/alembic/README.md)。API 期望的 revision 是 `tb0014`（`role_check.py` 的 `EXPECTED_SCHEMA_REVISION`）。本地 Auth 地址为 54321，数据库为 54322；它们属于开发环境。根目录执行 `npm.cmd run infra:stop` 停止本地基础设施，正常停止保留数据；不要为日常启动执行数据库 reset 或删除 Docker 卷。若找不到 Docker 命令，使用 Docker Desktop 自带 CLI 或先将其目录加入当前终端 PATH。

M0 有可运行的默认值，不创建环境文件也能启动。需要修改时，在文件不存在的情况下复制示例：

```powershell
if (-not (Test-Path backend/.env)) { Copy-Item backend/.env.example backend/.env }
if (-not (Test-Path apps/web/.env.local)) { Copy-Item apps/web/.env.example apps/web/.env.local }
```

后端 `APP_ENV=production` 关闭 Swagger/OpenAPI；前端 `BACKEND_ORIGIN` 指定 Python 服务地址。改配置后重启对应服务。浏览器调用同源 `/api/v1`，由 Next.js rewrite 转发，所以 M0 不需要放开跨域访问。

## 检查命令

### 一次性录音转写（M4 部分实现）

展会随手记和客户页均可点击“开始录音”；停止后经鉴权把音频一次性发到本地 API，校验格式/时长并调用所选转写适配器。默认是本地 Whisper small CPU INT8；配置百炼后音频会发送给阿里云北京地域处理。API 不创建录音数据库行、Storage 对象或临时音频文件；识别成功或失败后，网页都丢弃本次录音。没有录音回听、下载和刷新恢复，失败需重录或改用文字。开发 `/dev/audio` 只检查麦克风，停止后也立即丢弃。

录音按钮旁有可展开的口述清单，提示新客户的身份、产品、数量、价格、交付和跟进信息。转写成功后在当前页核对文字，点击“保存核对文字到会话”才进入数据库；未保存的转写文字刷新即丢失。客户页保存录音文字后自动发起一次 AI 整理，成功后仍需人工核对确认；整理失败时原文已保存，可点“整理 / 重试”，不会重新调用语音转写。展会随手记需先选择客户或仅留作笔记，不自动整理。公共记录可二次确认删除；已分配到客户的副本独立保留。音频不发送 Groq；即使环境变量选择 `groq`，一次性转写入口也会拒绝请求。旧持久化上传、对象转写、清单、下载和删除 API 已从代码中移除（请求返回 404）；`audio_assets`/`audio_transcriptions` 表仍留在历史迁移中，由团队模型新基线（EA-02a）统一重置。

名片识别（EA-09）现在只有本地替身，不识别图片，返回虚构文字。要在本机看流程，在 `backend/.env` 写 `CARD_RECOGNIZER=stub` 后重启 API；默认 `disabled`，界面不显示“拍名片”。`CARD_STUB_FILE` 可以指定一个 JSON 文件，按照片的 SHA-256 返回不同文字。`stub` 只能用在 development 和 test，否则 API 拒绝启动。

默认 `STT_PROVIDER=local_whisper`。先用 `experiments/faster-whisper-cpu/prepare_model.py` 从 Hugging Face 准备固定修订版模型到 `.tools/models/faster-whisper-small`，本地 Compose 只读挂载到 `/models/faster-whisper-small`；Windows 直接运行后端时设置 `STT_LOCAL_MODEL_PATH` 为本机绝对目录。`STT_LOCAL_THREADS` 默认 4，`STT_LOCAL_LANGUAGE` 默认 `zh`，可设 `en` 或 `auto`。每段最多 3 分钟、10 MB；服务端通过独立 PyAV 子进程验证 WebM/MP4/Ogg 的真实时长，模型子进程从 stdin 读音频字节。

要使用百炼，在百炼**北京地域**创建 API Key，填入被 Git 忽略的 `backend/.env`：`STT_PROVIDER=dashscope_fun_asr`、`DASHSCOPE_API_KEY=你的密钥`，然后重建/重启 API：`docker compose --env-file .tools/compose.env up -d --build --wait api`。直接运行后端时也读取同一 `backend/.env`。百炼 HTTP 非实时入口使用 `fun-asr-realtime`，把 WebM/MP4/Ogg 录音以 Base64 发给供应商；不使用公开音频 URL，也不在应用中保存音频。非北京地域的密钥不可用于此入口，云端对音频的处理与保留按阿里云政策执行。2026-10-11 已用示例音频完成真实 API 调用和浏览器录音闭环；费用、真实展会噪声和手机真机仍需验收。详见 [ADR 0011](docs/adr/0011-一次性本地转写且不留存录音.md)和 [ADR 0012](docs/adr/0012-百炼可选云端转写.md)。[百炼接口文档](https://help.aliyun.com/zh/model-studio/non-real-time-speech-recognition-for-fun-asr-realtime)。

2026-10-12 起，网页调用 `POST /api/v1/conversations/{id}/transient-transcription?stream=true`，以 SSE 接收百炼可能逐步更新的文字；本地 Whisper 仍在完成后返回一次。服务端先鉴权和校验音频，`partial` 只用于屏幕预览，只有 `succeeded` 才可核对保存；`failed` 会清除预览。旧 JSON 接口仍可用。该方式仍在停止录音后上传整段音频，目标是缩短首次见到文字的等待，实际样例暂未观察到提前出字，并不等同边录边识别。网页和 API 改动后同时重建：`docker compose --env-file .tools/compose.env up -d --build --wait api web`。见 [ADR 0013](docs/adr/0013-一次性录音的流式转写预览.md)。

旧录音清理定时器、`cleanup_audio.py` 和 `purge_legacy_audio.py` 已移除，`SUPABASE_STORAGE_KEY`、`AUDIO_RETENTION_DAYS` 不再读取（留在旧 `.env` 中会被忽略，可删除）。本机 2026-10-10 执行清除后对象数为零；其他仍有旧 bucket 对象的环境，需要先从 Git 历史（提交 `5d21680` 及更早）取回 `purge_legacy_audio.py` 执行，外部备份和已导出的旧录音需分别检查。

在 `apps/web/` 执行 `npx.cmd playwright test tests/audio-recorder.spec.ts tests/health.spec.ts` 检查设备页。设置 `$env:TEST_LOCAL_SUPABASE='1'` 后执行 `npx.cmd playwright test tests/audio-transient.spec.ts` 检查一次性转写 UI；测试用 Edge 合成设备和 HTTP 转写替身，不代表真实展会噪声或手机真机。后端 `tests/test_transient_transcription.py` 验证鉴权、失败语义、转写前后 app/storage 表行数不变、应用不访问 Storage API，以及旧录音接口已不存在。

### M2 文字录入与模型配置

已有用户先按上方锁文件步骤安装新增 PyAV（当前 18.1.1；18.1.0 因 double-free 被上游撤回），再在 `backend/` 执行 `python -m alembic upgrade head`（也可以重跑基础设施脚本）。（历史说明：此处原为增量迁移到 0007；EA-02a 起迁移链已重置为团队基线，见上方“可选配置”。）PyAV 二进制包自带 FFmpeg，无需额外安装 ffmpeg 命令。本机 Anaconda 中 zstandard 二进制被其他程序占用，暂固定兼容版本 0.24.0；不要为升级依赖删除环境目录。拉取排除 orjson 的变更（EA-SEC-01）后，已有开发环境须在 `backend/` 执行一次 `uv sync --frozen`，否则旧虚拟环境里仍有 orjson，`tests/test_no_orjson.py` 会失败。

进入展会 → 新建客户 → 输入一段交流 → 保存原文并整理。当前缺 OpenRouter 配置会显示“原文已保存”；稍后填写 `backend/.env` 的 `OPENROUTER_API_KEY` 和 `EXTRACTION_MODEL`，重启后端，再打开同一客户重试。密钥仅放后端，模型需支持 JSON Schema。

整理成功后逐项核对，点击“仅保存草稿”或“确认保存”。只有已确认记录进入 Excel；再次编辑已确认资料会创建新草稿，旧确认版本仍可导出。当前可在同一客户继续补充；未提及的字段保留，明确删除才清空。当前草稿优先作为基线，确认前显示与已确认资料的差异。上一条整理失败时先重试，再追加下一条；未保存的表单输入不视为已落库。模型调用是请求内处理，总预算 75 秒；中断状态可刷新查看，两分钟后重试，不承诺后台自动完成。

学习入口：在 `backend/` 执行 `python examples/01_structured_extraction.py`。没有配置时退出并说明未调用模型；有配置时会实际消耗额度。详见[LangChain 学习笔记](docs/学习笔记/03_LangChain第一次结构化提取.md)。

批量模型回归：在 `backend/` 执行 `python examples/evaluate_extraction.py` 离线校验 32 条虚构样例；配置后执行 `python examples/evaluate_extraction.py --run --limit 2 --output evaluation-first.json` 付费试跑。去掉 `--limit` 执行完整样例集，`--model` 可覆盖模型以便对比；报告路径必须是新文件。自动断言与人工核对分开记录，详见[回归样例说明](backend/tests/fixtures/README.md)。真实供应商回归尚未验收。

### M3 客户历史

重新打开客户可查看历史和草稿；初始加载最近 50 条，可点击“加载更早记录”。模型上下文只包含当前客户，最近历史上限 10 条/12000 字符，完整资料基线与当前输入保留。超出窗口的早期原文自动分批生成滚动摘要，每次最多新增 20 条/12000 字符，摘要最多 3000 字符；原始历史仍保留。

摘要使用同一 `OPENROUTER_API_KEY`，`SUMMARY_MODEL` 为空时复用 `EXTRACTION_MODEL`，也可指定另一个支持结构化输出的模型。长历史会增加摘要调用及费用。摘要阶段最多 20 秒，与提取共用 75 秒预算；失败仍可用最近消息、旧摘要和基线整理。积压分批追赶，页面会在存在未覆盖历史时提示核对旧约定。切换摘要模型不自动重建旧摘要；版本、覆盖范围、实际模型与错误保存在处理快照。真实摘要质量尚未验收，详见[学习笔记 08](docs/学习笔记/08_滚动摘要与上下文预算.md)。

旧页面保存冲突时保留本地输入，请核对后重新加载；模型整理期间资料变化则返回可重试状态，原有人工修改不覆盖。学习说明见[客户上下文与增量更新](docs/学习笔记/04_客户上下文与增量更新.md)。

### 展会随手记

进入展会后，顶部导航的“客户记录”和“展会随手记”分别打开独立页面。客户记录页一行显示一家公司，只读列出公司、国家、联系人、产品或需求和状态；手机窄屏显示公司、国家、联系人和操作。点击“查看”进入客户详情，可以查看完整资料、继续补充、编辑已确认资料或删除。列表中的“删除”也提供二次确认；删除会移除该客户及其原文、草稿和处理记录。展会随手记位于 `/exhibitions/{id}/notes`，输入原文并保存后刷新仍可查看。每条记录可选择“创建新客户”、当前展会已有客户或“仅留作展会笔记”。选择客户后进入客户详情，点击“整理 / 重试”，再核对草稿；缺模型配置仍保留原文。

若客户上一条记录尚未整理成功，先到客户页重试，再回来分配。归属确认后本轮不支持改派；删除客户会保留展会原文，显示目标已删除。公共笔记不会自动成为客户上下文或公司背景；尚无公共 AI 回复。见[公共原文分配与事务](docs/学习笔记/05_公共原文分配与事务.md)。

### 代码与本地集成检查

后端（在 `backend/`）：

```powershell
python -m ruff check .
python -m ruff format --check .
python -m pytest -q
```

真实数据库和账号测试需要已启动的本地 Supabase，以及根目录的 CLI 依赖。运行前在当前终端设置 `$env:TEST_LOCAL_SUPABASE='1'`，再执行 pytest 或下面的浏览器测试；未设置时集成用例会明确跳过。测试仅创建并清理本次临时账号，不应指向云端。

**一条命令跑后端全部测试（含 13 个数据库集成/用户隔离用例）**：Docker 已启动、根目录已 `npm ci`、已安装 uv 后，在仓库根目录执行：

```powershell
npm run test:integration
# 额外参数原样传给 pytest，例如：npm run test:integration -- -q -k isolation
```

脚本 [scripts/test-integration.py](scripts/test-integration.py) 用 `uv run --project backend`（首次会在 `backend/.venv` 安装锁定依赖）启动一个**独立**的一次性 Supabase 测试栈（`project_id=exhibition-leads-test-<仓库路径哈希>`，端口段按哈希在 55300–57200 中选择，多个 worktree 可同时运行互不干扰；默认段有端口被占用时自动换到下一个空闲段并打印一行说明，写了 `--port-base 56000` 之类而那一段被占用时直接报出被占用的端口），创建无特权 `app_runtime` 角色、执行 Alembic 迁移（不再创建音频 bucket），再以 `TEST_LOCAL_SUPABASE=1` 运行 `backend/tests`。防跳过：任何集成用例因未开启而被跳过，或完整运行时真正执行的数据库测试（使用 `local_users` 夹具）少于 `scripts/test-integration.py` 里的 `MIN_DB_TESTS`（等于当前数据库测试的总数；`--min-db-tests` 只能调高，调低会被拒绝），命令都会失败；只有 `-k`、`-m`、`--lf`、`--deselect`、`--ignore` 或测试路径/节点 ID 这类缩小测试集合的额外参数才免除该下限，这时输出会写明“Minimum of … not enforced: selection narrowed by …”。是否缩小由 pytest 插件 `scripts/pytest_db_counter.py` 按 pytest 解析后的配置判断，所以 `-v`、`-x` 等输出类参数和 `-W ignore::DeprecationWarning`、`--rootdir .` 这类带值的参数都不免除。结束后 `supabase stop --no-backup` 只删除测试栈及其数据卷，不影响开发用的 `exhibition-leads` 栈（54321/54322）和 `backend/.env`。加 `--keep` 可保留测试栈排查问题。

后端依赖漏洞审计：`uv run --no-project python scripts/audit_python_deps.py`（pip-audit 审计 `backend/requirements.lock`，再向 OSV 查询严重级别，有 Critical 时失败；`--fail-on high` 可收紧；OSV 查不到级别的漏洞在输出末尾以 UNKNOWN 单独列出，不导致失败）。

**orjson 已排除**：orjson 3.12.0 有 PYSEC-2026-4403 至 4406（含 1 个 Critical）且无修复版本，它只是 langsmith 的可选加速依赖。`backend/pyproject.toml` 用 `[tool.uv] exclude-dependencies = ["orjson"]` 把它排除出 `uv.lock` 和两个导出锁文件，langsmith 自动回退到标准库 json；`backend/Dockerfile` 用 `pip install --no-deps` 安装锁文件，防止 pip 按元数据补装。`backend/tests/test_no_orjson.py` 断言环境中无法导入 orjson。在 Anaconda 等非 uv 环境用 pip 安装锁文件时同样加 `--no-deps`。

CI 定义在 [.github/workflows/ci.yml](.github/workflows/ci.yml)：push 到 main 或开 PR 时运行；web 任务执行 lint、typecheck、format:check、Vitest 组件单元测试（`test:unit`）、`npm audit --audit-level=critical` 和 build，backend 任务执行 Ruff、上面的依赖审计与集成命令。只用 `ubuntu-latest` 和免费额度，按路径跳过无关任务，并取消同一分支的过时运行。因为只改文档的 PR 会跳过这些任务，另有 [.github/workflows/dependency-audit.yml](.github/workflows/dependency-audit.yml) 每周一只读锁文件审计前端、根目录 npm 和后端 Python 依赖（Critical 失败，也可手动触发）。

前端（先用上面的脚本启用 Node，再进入 `apps/web/`）：

```powershell
npm.cmd run lint
npm.cmd run format:check
npm.cmd run typecheck
npm.cmd run test:unit
npm.cmd run build
npm.cmd run test:e2e
```

`test:unit` 用 Vitest + jsdom 运行 `src/**/*.test.ts(x)`：基础组件（`src/components/ui/`）的结构和可访问性，以及设计令牌的对比度守护，不需要后端。基础组件预览页在开发服务器的 `/dev/ui`（`npm.cmd run dev` 后打开 http://127.0.0.1:3000/dev/ui，生产构建返回 404）；`tests/ui-preview.spec.ts` 在 Edge 里检查它的模态焦点、Esc、焦点环和 axe 扫描。

`next dev`（包括 Playwright 启动的开发服务器）以前会改写两个受版本管理的文件，改写被误提交过。现在不需要手工恢复（`restore-generated` 已删除）：`apps/web/next.config.ts` 设了 `agentRules: false`，Next 不再写 `apps/web/AGENTS.md`（该文件改为手写，不要加回 Next 的 `nextjs-agent-rules` 标记）；`apps/web/next-env.d.ts` 是 Next 生成的文件，dev 和 build 写出的内容不同，按 Next.js 文档的建议不进版本库（`apps/web/.gitignore`），`npm.cmd run typecheck` 会先执行 `next typegen` 生成它。刚克隆、还没跑过 typecheck、dev 或 build 时编辑器里可能提示找不到图片等类型，跑一次 `npm.cmd run typecheck` 即可。`src/generated-files.test.ts` 检查这三处配置没有被改回去。

已登录外壳（EA-16）的布局、导航、当前展会规则和跳转用 `npx.cmd playwright test -c playwright.shell.config.ts` 检查：只启动 Next.js 开发服务器（3101 端口），`/api/v1` 和 `/auth/v1` 都在浏览器里用替身数据拦截，不需要后端和 Supabase，也就不验证真实接口。加 `$env:SHELL_SCREENSHOTS='1'` 时在 `docs/ux/screenshots/ea-16/` 生成 360×640、390×844 截图供视觉验收。

手机本地队列、待处理和记录首页（EA-08、EA-07、EA-17）用 `npx.cmd playwright test -c playwright.ea08.config.ts --project=android-pixel`（或 `--project=webkit-iphone`）检查：同样只启动 Next.js 开发服务器、`/api/v1` 是替身，IndexedDB 是浏览器真实的。本机下载不了 Playwright 自带的 Chromium 时加 `$env:E2E_CHROMIUM_CHANNEL='msedge'` 用已安装的 Edge；加 `$env:SHELL_SCREENSHOTS='1'` 时截图写到 `docs/ux/screenshots/ea-08-review/`。这些是浏览器模拟，不等于真机（技术提案 §12.2）。离线时：已经打开的页面里能录、能打字，内容存在手机上，联网后自动上传；没有 Service Worker，断网时不能重新打开或刷新页面。

外壳放着不动时不重复读接口（EA-FIX-01）用 `npx.cmd playwright test -c playwright.prod.config.ts` 检查：它先 `next build` 再 `next start`（端口 3102，`E2E_PROD_PORT` 可改），因为这类问题只在压缩以后的生产构建里出现。CI 不跑它，改外壳的读取时要手动跑。

上手引导（EA-21）用 `npx.cmd playwright test -c playwright.onboarding.config.ts` 检查：同样只启动 Next.js 开发服务器、`/api/v1` 是替身，IndexedDB 是浏览器真实的。四个项目：`android-pixel`（Chromium 的假麦克风里放一段持续的音，试录“能用”走真的 `getUserMedia`）、`chromium-short-sound`（假麦克风里只有一声 0.1 秒的短音，落在两次读数之间也要判成“能用”）、`chromium-mic-denied`（浏览器真的拒绝麦克风）、`webkit-iphone`（Playwright 的 WebKit 没有假麦克风，Windows 上也没有 Web Audio，要量音量的用例在这里跳过）。加 `$env:SCREENSHOTS='1'` 时截图写到 `docs/ux/screenshots/ea-21-onboarding/`。加 `$env:E2E_PROD='1'` 时在生产构建（`next build` 加 `next start`）上跑同一组，默认是开发服务器。假麦克风的声音是配置文件生成到系统临时目录的 wav 文件，不打开电脑的真实麦克风。其它浏览器测试从 `tests/support/test.ts` 取 `test`：它让页面读到“这台手机上已经做过引导”，否则每个测试都会先停在引导上；新写的测试文件也从那里取。那里还会拦下 `mailto:` 等会打开本机程序的跳转（`onboarding.spec.ts` 用那里的 `guardedTest`）：拦下的网址要用 `takeBlockedUrls(page)` 取出来断言，没有断言的测试算失败；直接从 `@playwright/test` 取会被 `npm run lint` 拦下。iOS Safari 的麦克风权限框和音量表只能在真机上核对。

M2 页面全流程测试另外执行 `npx.cmd playwright test --config=playwright.workflow.config.ts`（同样要求 `TEST_LOCAL_SUPABASE=1`）。这组测试只能用隔离测试栈：`TEST_SUPABASE_WORKDIR` 指向它（例如 `scripts/test-integration.py --keep` 留下的 `.tools/supabase-test`），后端的 `DATABASE_URL`、`SUPABASE_URL` 也要用环境变量指向同一个栈；缺任何一个、或指向 54321/54322（开发者自己的栈），配置在启动后端之前就报错退出（`apps/web/tests/support/isolated-stack.ts`）。它在独立测试进程中替换 AI 端口，账号、数据库、确认和 Excel 仍使用实际实现；正式 `app.main` 不包含测试 AI 开关。两个浏览器测试命令默认使用相同的独立端口，不要同时运行；需要同时跑两套（例如两个 worktree）时，给其中一套设置 `E2E_BACKEND_PORT`、`E2E_WEB_PORT`、`E2E_SHELL_PORT`（默认 8100、3100、3101，见 [playwright.config.ts](apps/web/playwright.config.ts)）。

浏览器测试使用已安装的 **Microsoft Edge**，自动在 3100/8100 启动独立前后端并在结束后关闭，不复用你的 3000/8000 服务。无需下载 Playwright Chromium。需要让 `python` 指向已安装后端依赖的 Python 3.13 环境。测试配置见 [playwright.config.ts](apps/web/playwright.config.ts)。

邀请流程（EA-03、EA-03b）的端到端测试在 `apps/web/tests/team-invites*.spec.ts`（68 个，另有 3 个 `test.fixme` 标出还没决定的缺陷 D2、D4、D5），用单独的配置运行，同样要求本机 Supabase（含 Mailpit）已启动并配置好、`TEST_LOCAL_SUPABASE=1`：

```powershell
cd apps/web
$env:TEST_LOCAL_SUPABASE='1'
npx.cmd playwright test -c playwright.invites.config.ts --project=edge            # 桌面 Edge
npx.cmd playwright install webkit chromium                                         # 第一次跑移动项目前下载浏览器
npx.cmd playwright test -c playwright.invites.config.ts --project=webkit-iphone   # WebKit + iPhone 13 参数
npx.cmd playwright test -c playwright.invites.config.ts --project=android-pixel   # Chromium + Pixel 7 参数
```

- 同一个配置也跑 `apps/web/tests/auth-codes.spec.ts`（EA-SEC-06：注册确认和找回密码的验证码、地址里没有凭证、设置新密码页的打开条件）。其中“过期”的用例经 `backend/tests/age_auth_code.py` 改本机测试栈里一个 `@example.test` 账号的发信时间，需要 `python` 指向后端依赖环境。
- 不加 `--project` 时三个项目都跑（Edge 单个项目本机约 8 分钟）。移动项目是引擎加设备参数的模拟，不等于真机。
- 非默认的 Supabase 栈用 `TEST_SUPABASE_WORKDIR` 指定 `--workdir`（测试和账号清理都读它），`SUPABASE_CLI` 可指定 CLI 可执行文件；后端和前端仍读 `backend/.env`、`apps/web/.env.local`。换 `E2E_WEB_PORT` 不需要改这个栈的配置：邮件里只有验证码，不再跳转。
- 测试账号的邮箱是 `e2e-<本次运行编号>-…@example.test`；跑完由 `tests/support/invites-teardown.ts` 按运行编号删除（先删团队再删账号，与其他 e2e 共用 `backend/tests/cleanup_test_users.py`）。
- 账号清理、后端集成测试和本机脚本（`configure-local.py`、`reset-app-schema.py`、`test-integration.py`）的数据库连接、Auth/REST 请求和迁移，经 `scripts/local_stack.py` 只连本机栈（EA-SEC-05）：数据库和 Auth 地址必须是字面的 `127.0.0.1` 或 `[::1]`，并与 `supabase status` 的 `DB_URL`、`API_URL` 一致（`localhost`、Unix 套接字、多个 host 都会被拒绝）。`PGHOST`、`PGHOSTADDR`、`PGPORT` 不起作用（stderr 提示一行已忽略）；设置了 `PGSERVICE` 或 `PGSERVICEFILE` 时拒绝运行，先在当前终端清掉它们。迁移的 alembic 子进程去掉所有以 `PG` 开头的环境变量，迁移连接串显式传入，也必须是字面回环地址。HTTP 不使用代理环境变量和系统代理，Auth 返回重定向视为失败；Supabase CLI 运行时去掉代理变量并关闭遥测（`SUPABASE_TELEMETRY_DISABLED=1`、`DO_NOT_TRACK=1`）。被测应用自己的连接和 HTTP 不经这个模块（其 httpx 客户端读代理变量，见 backlog EA-SEC-07）。
- 删除一个真实用户用 `scripts/delete-user.py`（EA-CLOUD-05）：它和上面的测试账号清理工具是两套代码，在维护环境里用迁移连接和 Supabase 管理密钥运行，默认只预览。用法、会删什么留什么见 [deploy/README.md](deploy/README.md) 的“删除用户”。
- CI 的 `e2e-invites` 任务在 `apps/web/**`、`backend/**`、`supabase/**`、`scripts/configure-local.py`、`scripts/local_supabase.py` 或工作流变化时，用一次性的本地 Supabase 并行跑 `webkit-iphone`、`android-pixel` 两个项目；它不是必需检查。

`npm run build` 构建生产版本；随后 `npm run start` 启动。生产首页不显示联调入口，`/dev/health` 返回 404。这些是本地生产构建验证，尚未部署公网服务。

## 代码阅读顺序

M1 推荐先读[账号、数据库与依赖注入](docs/学习笔记/02_账号数据库与依赖注入.md)，再沿 `presentation/dependencies.py → exhibitions/application/service.py → exhibitions/infrastructure/repository.py` 看一次请求如何落库。M2 从[LangChain 学习笔记](docs/学习笔记/03_LangChain第一次结构化提取.md)和 `modules/leads/infrastructure/extractor.py` 开始。

1. [health-panel.tsx](apps/web/src/app/dev/health/health-panel.tsx)：按钮和页面状态。
2. [api-client.ts](apps/web/src/lib/api-client.ts)：fetch、超时和响应检查。
3. [next.config.ts](apps/web/next.config.ts)：转发 `/api/v1` 到 Python。
4. [main.py](backend/src/app/main.py)：相当于装配入口，阅读请求中间件。
5. [health.py](backend/src/app/presentation/health.py)：路由与 Pydantic 响应 DTO。
6. [config.py](backend/src/app/shared/infrastructure/config.py) 和 [errors.py](backend/src/app/presentation/errors.py)：配置与错误边界。
7. [从 .NET 到 Python 项目](docs/学习笔记/01_从NET到Python项目.md)：解释这些文件和 Python 概念。

## 常见问题

模型切换：在已有 `backend/.env` 设置 `AI_PROVIDER=openrouter|deepseek|ollama` 和对应 `EXTRACTION_MODEL`。DeepSeek 官网另填 `DEEPSEEK_API_KEY`，Ollama 不需要云端密钥；OpenRouter 原配置保留。提取与摘要同时切换，`SUMMARY_MODEL` 为空时复用提取模型。完整配置块、Compose 重建和单条验证命令见[模型切换与本地 Ollama](docs/学习笔记/09_模型供应商切换与本地Ollama.md)。

访问外部模型或转写供应商需要代理时，在 `backend/.env` 设置 `PROVIDER_HTTP_PROXY=http://主机:端口`。后端不读 `HTTP_PROXY` 等变量，也不读 Windows 系统代理；核对登录令牌和 Ollama 永远直连。各客户端的规则见[部署说明](deploy/README.md#对外-http-请求和代理)。

排查后端请求时，从响应头 `X-Request-ID` 获取编号，在本地 Compose 的 `docker compose --env-file .tools/compose.env logs api` 输出中搜索。HTTP 日志包含路由模板、状态码和总耗时；文字整理的 `processing_result` 同时包含实际 `run_id`、`status` 和 `error_code`。HTTP 200 仍可能对应 `status=failed`，按错误码排查。缓存重放使用已有运行编号，不表示再次调用模型。

默认兜底日志仅保留异常类型，不输出异常正文或堆栈；不打印请求体、认证头及具体查询参数。当前未完成转写/摘要阶段日志和生产日志链路验收。已有 Compose 容器需重新构建 API 才能使用本次代码：`docker compose --env-file .tools/compose.env up -d --build --wait api`。

| 现象 | 处理 |
|---|---|
| 找不到 python/模块 | 用 `python -c "import sys; print(sys.executable)"` 检查解释器；本机可传入 README 中的完整路径 |
| 找不到 node/npm | 用前端启动脚本，或在当前终端点加载 use-local-node.ps1 |
| 提示端口占用 | 停止自己以前启动的服务；或后端脚本传 `-Port 8001` 并修改 BACKEND_ORIGIN，前端脚本传 `-Port 3001` |
| 页面正常但连接失败 | 先打开后端健康接口，检查 Python 终端，再检查 BACKEND_ORIGIN；保留请求 ID 排错 |
| 安装时 pyd 文件拒绝访问 | 可能被别的 Python 进程占用；不要删除环境目录或盲目杀进程，先确认依赖版本。本次已保留兼容的 Pydantic 核心版本 |
| pytest 出现依赖库弃用警告 | 当前测试可通过，warning 与失败不同；记录见开发记录，升级依赖时统一处理 |
| npm 提示 ESLint 9 已弃用 | 当前 Next.js 配套插件尚不兼容 ESLint 10，暂固定通过验证的 9.39.5；后续一起升级插件和 ESLint |

## 项目文档

- [图解学习笔记：把这个项目看明白](docs/学习笔记/index.html)：推荐先读。找到文件后双击，用浏览器离线打开；包含 01–09 的大白话解释、流程图、四组交互演示、代码对照和打印/PDF 入口，无需启动项目。GitHub 文件页可下载原始 HTML 后打开。
- [开发规则](AGENTS.md)
- [技术方案](docs/技术方案与后端架构_V0.1.md)
- [开发计划](docs/前后端开发计划_V0.1.md)
- [开发记录](docs/开发记录.md)
- [架构决策](docs/adr/README.md)

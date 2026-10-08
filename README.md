# Exposition Agent · AI 展会线索助手

把展会现场的零散交流整理成可核对、可追踪、可导出的客户线索。面向手机和 PC 网页：先保存原始记录，AI 提取结构化草稿，再由人工确认客户资料，最终导出 Excel。

> 当前处于 MVP 开发阶段。账号、展会、文字记录、客户确认与录音存储已接入真实本地基础设施；DeepSeek 官网已通过固定虚构样例和一次 Docker 网页/数据库真实模型闭环，语音转写、手机真机和生产部署尚未验收。

## 功能进度

| 功能 | 当前状态 |
|---|---|
| 注册、登录、密码找回 | 本地 Supabase Auth 与开发邮件验证通过 |
| 展会、公共笔记、客户历史 | PostgreSQL 持久化，用户隔离；显式选择客户归属 |
| AI 整理与人工确认 | 三种适配器及草稿确认已实现；DeepSeek 官网 32 条虚构提取样例及一次 Docker 网页建展、整理、确认、刷新和 Excel 闭环通过；长历史与 Ollama 本地性能待验收 |
| 客户增量与 Excel | 追加上下文、人工确认后更新资料、导出已确认客户 |
| 录音与私有存储 | 录音/回听、幂等上传、实际解码时长校验、鉴权下载、主动删除及清理命令 |
| 语音转写 | Groq 与本地 Whisper small CPU INT8 适配器、原始转写缓存、人工核对与消息保存已实现；真实展会录音效果待验收 |
| 历史摘要 | 超出最近窗口后分批压缩早期原文，保存覆盖范围/版本，失败降级；真实摘要质量待验收 |
| 部署准备 | Linux 镜像、Compose/Caddy、就绪探针和清理定时模板已提供；公网部署待执行 |
| 后续工作 | 真实模型/转写/摘要验证、手机真机验收、生产部署与清理定时器 |

本地 CPU 语音识别的 [基准与模型准备](experiments/faster-whisper-cpu/README.md)已接入产品转写入口；[离线 HTML 流程图](docs/学习笔记/10_本地Whisper转写.html)解释实现。真实展会录音质量仍待验收。

## 技术栈与目录

前端使用 Next.js、React、TypeScript；后端使用 Python、FastAPI、Pydantic、SQLAlchemy/Alembic；AI 使用 LangChain，可选 OpenRouter、DeepSeek 官网或 Ollama；身份、数据库和私有对象存储使用 Supabase。后端采用模块化单体，业务用例与数据库、模型、文件存储适配器分开，核心实现附中文说明与 .NET 类比。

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
- 录音默认保留 7 天，到期后禁止下载；物理清理需运行维护命令，生产定时器尚未部署。重要录音请提前下载。
- 仓库保留 npm、uv 和导出的 Python 依赖锁文件，以便复现开发环境。详细操作与当前限制见下文。

## 开发状态说明

当前实现 **M0/M1、M2 文字流程与 M3 客户追加/公共记录/滚动摘要代码**：账号、展会、原文持久化、显式客户选择、LangChain/OpenRouter 适配器、草稿编辑/确认、客户内增量合并和 Excel。数据保存在本机 Docker PostgreSQL。M4 支持录音、私有上传、刷新恢复、鉴权下载、Groq 或本地 Whisper 转写及核对消息流程，真实展会录音效果尚未验收。文字模型、长历史摘要和手机真机仍需更多实际场景验证。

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

### 可选：宿主机运行前后端

完成下文依赖安装后，先打开 Docker Desktop，在项目根目录执行基础设施启动：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-infra.ps1 -Python python
```

脚本启动本地数据库、Auth、网关、邮件、Storage 与 PostgREST，生成被 Git 忽略的环境文件，执行 Alembic 迁移并创建私有 `exhibition-audio` bucket。重复运行保留业务数据和已有本地运行密码；不会覆盖云端数据库配置。默认不启动 Studio 等未用服务。启动后再打开两个 PowerShell 终端运行前后端，用 `Ctrl+C` 停止。

从旧版升级首次启用 Storage 时，先在项目根目录执行 `npm.cmd run infra:stop`，再执行上述启动脚本（也可给启动脚本添加 `-Restart`）。普通 stop 保留数据，不要使用 reset 或删除卷。本轮已完成本机 Storage 初始化。若网关返回 `name resolution failed`，检查旧实例是否仍停用了 `storage-api` 和 `postgrest`。不要把 `.tools/infra-start.log` 或 Supabase status 完整输出发到聊天，它们可能包含本地凭证。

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
- 本地邮件收件箱：http://127.0.0.1:54324 （打开确认邮件/找回密码邮件中的链接）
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

修改表结构后，在 `backend/` 执行 `python -m alembic upgrade head`。本地 Auth 地址为 54321，数据库为 54322；它们属于开发环境。根目录执行 `npm.cmd run infra:stop` 停止本地基础设施，正常停止保留数据；不要为日常启动执行数据库 reset 或删除 Docker 卷。若找不到 Docker 命令，使用 Docker Desktop 自带 CLI 或先将其目录加入当前终端 PATH。

M0 有可运行的默认值，不创建环境文件也能启动。需要修改时，在文件不存在的情况下复制示例：

```powershell
if (-not (Test-Path backend/.env)) { Copy-Item backend/.env.example backend/.env }
if (-not (Test-Path apps/web/.env.local)) { Copy-Item apps/web/.env.example apps/web/.env.local }
```

后端 `APP_ENV=production` 关闭 Swagger/OpenAPI；前端 `BACKEND_ORIGIN` 指定 Python 服务地址。改配置后重启对应服务。浏览器调用同源 `/api/v1`，由 Next.js rewrite 转发，所以 M0 不需要放开跨域访问。

## 检查命令

### 录音与私有上传（M4 部分实现）

展会随手记和客户页均可点击“开始录音”，停止后回听、下载备份或点击“上传录音到当前会话”。只有收到服务器确认才显示“录音已上传”；刷新后在“会话录音”中下载。上传失败时本页音频保留，重试使用相同标识；刷新后若看到 pending 记录，可选择此前下载的原文件重传，内容不一致会返回冲突。未上传前请下载备份，浏览器返回等操作不保证出现离开提醒。上传后需显式转写和核对保存，不自动填写客户资料；公共会话的音频不会随文字分配移动到客户。

转写配置：`STT_PROVIDER` 可选 `groq`（默认）或 `local_whisper`。Groq 使用后端 `GROQ_API_KEY` 与 `STT_MODEL`（`whisper-large-v3` 或 `whisper-large-v3-turbo`），会向供应商上传录音并可能计费。本地模式使用 Whisper small CPU INT8，不需要 Groq Key；先用 `experiments/faster-whisper-cpu/prepare_model.py` 从 Hugging Face 下载固定模型到 `.tools/models/faster-whisper-small`，然后在 `backend/.env` 设置 `STT_PROVIDER=local_whisper`。当前本机已这样配置，Compose 将该目录只读挂载到 API 的 `/models/faster-whisper-small`；Windows 直接运行后端时另需将 `STT_LOCAL_MODEL_PATH` 指向本机绝对目录。`STT_LOCAL_THREADS` 默认 4，`STT_LOCAL_LANGUAGE` 默认 `zh`，可设 `en` 或 `auto`；`auto` 在静音冒烟测试中明显更慢，中英混合效果仍待真实录音检查。依赖已锁定，Docker 运行需重建 API：`docker compose --env-file .tools/compose.env up -d --build --wait api`。新环境仍先在 `backend/` 执行 `python -m alembic upgrade head`（当前 0009）。缺模型返回明确错误，不产生假文本；已有成功转写继续复用，不因切换供应商自动重转。

转写成功 → 核对转写文字 → 保存核对文字到会话 → 客户页整理，或公共记录先选择客户 → 核对字段并确认。原始转写可恢复，修正内容未提交时只保留在本页；保存后再更正请追加会话消息。提取失败只重试整理，成功的转写不会重调供应商。转写运行中可手动刷新，120 秒后可重试；供应商成功但落库前进程崩溃仍可能重复计费。消息时间采用首次上传登记时间，晚上传的旧录音请在文字里明确日期。录音删除或到期不删除已保存会话文字；删除录音前先保存核对文字。详见[转写学习笔记](docs/学习笔记/07_语音转写与分阶段重试.md)。

后端新增 `SUPABASE_STORAGE_KEY`，仅用于 Storage 的 service-role JWT，不能放到 `NEXT_PUBLIC_*`。本地配置脚本从 CLI 写入后端 `.env`，不需要手工粘贴。云端需自行创建同名私有 bucket、限制 10 MB 和 audio/webm、audio/mp4、audio/ogg，并保持普通用户无直接对象权限；本轮未验证云端部署。缺配置时上传返回 503，保留原文件重试；改配置后重启后端。

服务端限制 10 MB，并在独立进程用 PyAV 实际解码 WebM/MP4/Ogg，要求单音轨、单/双声道、8–96 kHz，时长不超过 180 秒加 0.5 秒封装余量。页面显示实际时长与到期时间，支持确认删除和删除失败重试。旧录音显示“未校验时长”。详见 [ADR 0006](docs/adr/0006-音频解码与可重试清理.md)。

新增录音默认保留 7 天，后端 `AUDIO_RETENTION_DAYS=7` 可配置为 1–365 天，仅影响新登记。旧录音从迁移 0007 执行时起保留 7 天。过期后 API 不再允许下载；请提前下载重要录音。删除会话或账号后保留清理清单，外部对象由维护命令清理。

在 `backend/` 使用已安装锁文件依赖的 Python 执行 `python scripts/cleanup_audio.py --dry-run` 预览；执行 `python scripts/cleanup_audio.py --limit 100` 处理到期、孤立和待删除对象。可追加 `--owner <账号 UUID>` 限定范围。需要后端 `MIGRATION_DATABASE_URL` 和 `SUPABASE_STORAGE_KEY`，只在受控运维终端运行。输出仅包含计数；失败退出码为 1，清单保留并在五分钟后可重试。成功墓碑每天再核对一次，覆盖在途上传晚到的对象。**尚未部署定时器**，生产需周期运行该命令；仅运行 API 不会物理清理过期对象。

每段录音前台计时最多 3 分钟，接收到的音频最多 10 MB。保持页面前台，后台挂起可能延迟停止。浏览器按实际支持的格式录制，下载扩展名为 webm/m4a/ogg。权限被拒绝、没有麦克风或设备占用时页面提供重试说明。

开发服务器默认可访问 `http://127.0.0.1:3000/dev/audio` 独立检查设备（本机当前端口为 3200；不要求登录，不上传录音）；生产环境无此入口。手机需要可访问的 HTTPS 地址，不能用普通局域网 HTTP 推断录音兼容性。尚未做手机真机或物理麦克风验收。

在 `apps/web/` 执行 `npx.cmd playwright test tests/audio-recorder.spec.ts tests/health.spec.ts`，使用独立 3100/8100 测试服务。真实上传测试需先启用本地 Storage，再设置 `$env:TEST_LOCAL_SUPABASE='1'` 并执行 `npx.cmd playwright test tests/audio-upload.spec.ts`；终端 PATH 需包含 Python、项目 Node 和 Docker CLI。录音测试使用 Edge 合成音频设备，不需要真实麦克风或转写凭证。详见[录音与资源生命周期](docs/学习笔记/06_浏览器录音与资源生命周期.md)。

### M2 文字录入与模型配置

已有用户先按上方锁文件步骤安装新增 PyAV 18.1.0，再在 `backend/` 执行 `python -m alembic upgrade head`（也可以重跑基础设施脚本），当前增量迁移到 0007；不会清空旧数据。PyAV 二进制包自带 FFmpeg，无需额外安装 ffmpeg 命令。本机 Anaconda 中 zstandard 二进制被其他程序占用，暂固定兼容版本 0.24.0；不要为升级依赖删除环境目录。

进入展会 → 新建客户 → 输入一段交流 → 保存原文并整理。当前缺 OpenRouter 配置会显示“原文已保存”；稍后填写 `backend/.env` 的 `OPENROUTER_API_KEY` 和 `EXTRACTION_MODEL`，重启后端，再打开同一客户重试。密钥仅放后端，模型需支持 JSON Schema。

整理成功后逐项核对，点击“仅保存草稿”或“确认保存”。只有已确认记录进入 Excel；再次编辑已确认资料会创建新草稿，旧确认版本仍可导出。当前可在同一客户继续补充；未提及的字段保留，明确删除才清空。当前草稿优先作为基线，确认前显示与已确认资料的差异。上一条整理失败时先重试，再追加下一条；未保存的表单输入不视为已落库。模型调用是请求内处理，总预算 75 秒；中断状态可刷新查看，两分钟后重试，不承诺后台自动完成。

学习入口：在 `backend/` 执行 `python examples/01_structured_extraction.py`。没有配置时退出并说明未调用模型；有配置时会实际消耗额度。详见[LangChain 学习笔记](docs/学习笔记/03_LangChain第一次结构化提取.md)。

批量模型回归：在 `backend/` 执行 `python examples/evaluate_extraction.py` 离线校验 32 条虚构样例；配置后执行 `python examples/evaluate_extraction.py --run --limit 2 --output evaluation-first.json` 付费试跑。去掉 `--limit` 执行完整样例集，`--model` 可覆盖模型以便对比；报告路径必须是新文件。自动断言与人工核对分开记录，详见[回归样例说明](backend/tests/fixtures/README.md)。真实供应商回归尚未验收。

### M3 客户历史

重新打开客户可查看历史和草稿；初始加载最近 50 条，可点击“加载更早记录”。模型上下文只包含当前客户，最近历史上限 10 条/12000 字符，完整资料基线与当前输入保留。超出窗口的早期原文自动分批生成滚动摘要，每次最多新增 20 条/12000 字符，摘要最多 3000 字符；原始历史仍保留。

摘要使用同一 `OPENROUTER_API_KEY`，`SUMMARY_MODEL` 为空时复用 `EXTRACTION_MODEL`，也可指定另一个支持结构化输出的模型。长历史会增加摘要调用及费用。摘要阶段最多 20 秒，与提取共用 75 秒预算；失败仍可用最近消息、旧摘要和基线整理。积压分批追赶，页面会在存在未覆盖历史时提示核对旧约定。切换摘要模型不自动重建旧摘要；版本、覆盖范围、实际模型与错误保存在处理快照。真实摘要质量尚未验收，详见[学习笔记 08](docs/学习笔记/08_滚动摘要与上下文预算.md)。

旧页面保存冲突时保留本地输入，请核对后重新加载；模型整理期间资料变化则返回可重试状态，原有人工修改不覆盖。学习说明见[客户上下文与增量更新](docs/学习笔记/04_客户上下文与增量更新.md)。

### 展会随手记

在展会页“展会随手记”输入原文并保存，刷新后记录仍在。每条记录可选择“创建新客户”、当前展会已有客户或“仅留作展会笔记”。选择客户后进入客户详情，点击“整理 / 重试”，再核对草稿；缺模型配置仍保留原文。

若客户上一条记录尚未整理成功，先到客户页重试，再回来分配。归属确认后本轮不支持改派；删除客户会保留展会原文，显示目标已删除。公共笔记不会自动成为客户上下文或公司背景；尚无公共 AI 回复。见[公共原文分配与事务](docs/学习笔记/05_公共原文分配与事务.md)。

### 代码与本地集成检查

后端（在 `backend/`）：

```powershell
python -m ruff check .
python -m ruff format --check .
python -m pytest -q
```

真实数据库和账号测试需要已启动的本地 Supabase，以及根目录的 CLI 依赖。运行前在当前终端设置 `$env:TEST_LOCAL_SUPABASE='1'`，再执行 pytest 或下面的浏览器测试；未设置时集成用例会明确跳过。测试仅创建并清理本次临时账号，不应指向云端。

前端（先用上面的脚本启用 Node，再进入 `apps/web/`）：

```powershell
npm.cmd run lint
npm.cmd run format:check
npm.cmd run typecheck
npm.cmd run build
npm.cmd run test:e2e
```

M2 页面全流程测试另外执行 `npx.cmd playwright test --config=playwright.workflow.config.ts`（同样要求 `TEST_LOCAL_SUPABASE=1`）。它在独立测试进程中替换 AI 端口，账号、数据库、确认和 Excel 仍使用实际实现；正式 `app.main` 不包含测试 AI 开关。请勿同时运行两个浏览器测试命令，它们使用相同独立端口。

浏览器测试使用已安装的 **Microsoft Edge**，自动在 3100/8100 启动独立前后端并在结束后关闭，不复用你的 3000/8000 服务。无需下载 Playwright Chromium。需要让 `python` 指向已安装后端依赖的 Python 3.13 环境。测试配置见 [playwright.config.ts](apps/web/playwright.config.ts)。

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

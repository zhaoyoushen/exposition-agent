# 海外展会 AI 客户助手（Exposition Agent）

**让中国中小企业在海外展会上，不漏掉客户、不浪费时间，并知道展后应该优先跟进谁。**

这是一个面向中小参展商、创业公司和小型外贸团队的轻量工具，聚焦展会现场记录和展后跟进准备。它的目标是让销售人员接待完客户后，用几十秒口述沟通内容，得到可核对的客户资料，并在展后更快找到值得跟进的线索。已有 CRM 的团队可以通过 Excel 使用这些资料；产品不要求他们更换系统。

> **当前是第一版 MVP 开发中，不是下文全部愿景已经实现。** 当前网页已有账号、展会、语音/文字输入、AI 整理草稿、人工确认、客户历史和 Excel 导出等本地功能；真实展会环境、手机真机和生产部署仍待验收。公司公开信息调查已有手动试用入口，真实展会客户身份和信息质量仍待验证；客户优先级评分、自动跟进建议、付费套餐和团队协作属于后续方向。

## 解决什么问题

展会现场接待节奏快，纸笔、手机备忘录和零散聊天记录容易漏掉客户身份、需求、数量及下一步动作。展后再把名片和笔记逐一整理进 Excel，既耗时，也可能记错“哪张名片对应哪次交流”。当一场展会积累几十到上百条线索时，团队还需要判断先联系谁、调查哪些公司，容易把时间花在低价值线索上。

第一版先解决**记录和整理**：保留原始交流内容，让 AI 提取候选字段，由人确认后形成客户记录。长期希望在可靠记录的基础上，帮助团队筛选优先跟进对象，减少遗漏和重复整理。

## 第一版要验证的行为

最关键的问题是：**参展人员是否愿意在接待完客户后，对着手机说 20–40 秒，并用整理结果完成一条可直接使用的客户记录？**

```text
语音输入 → 语音转文字 → AI 提取客户信息 → 人工核对/修改 → 保存客户记录 → 导出 Excel
```

网页也提供文字输入；名片或手写图片可识别为待核对文字。AI 输出只是草稿，用户确认后才成为正式客户资料。后续补充交流会进入同一客户的历史，便于跨天继续记录。

第一版主要核对这些实际效果：现场录入是否比纸笔或备忘录省时、转写在噪声和多语言下是否可靠、提取字段是否符合外贸人员习惯、客户资料能否在展后直接用于跟进，以及用户是否愿意持续使用。判断客户优先级和收费意愿属于后续验证，不能用当前代码测试代替真实用户反馈。

## 当前版本进度

| 功能 | 当前状态 |
|---|---|
| 注册、登录、密码找回 | 本地 Supabase Auth 与开发邮件验证通过 |
| 展会、公共笔记、客户历史 | PostgreSQL 持久化，用户隔离；公共记录可删除，客户归属显式选择 |
| 新建客户 | 点击仅打开录入页；首次提交文字、语音核对文字或图片识别文字后才创建客户和首条原文，离开空白页不会留下客户 |
| AI 整理与人工确认 | 三种适配器及草稿确认已实现；DeepSeek 官网 32 条虚构提取样例及一次 Docker 网页建展、整理、确认、刷新和 Excel 闭环通过；长历史与 Ollama 本地性能待验收 |
| 客户增量、查找与 Excel | 追加上下文、人工确认后更新资料；客户列表分页和关键词搜索；导出已确认客户 |
| 录音与转写 | 停止后一次性提交到所选适配器，默认本地 Whisper、可选百炼 Fun-ASR-Realtime；百炼有中间结果时预览识别草稿，完成后才可核对保存；不创建录音对象；真实展会录音效果待验收 |
| 名片与手写图片 | 新建客户、客户详情和展会随手记可拍照或选 JPEG/PNG/WebP 图片；百炼 OCR 读取原文，千问将国家、城市等可翻译文字转为中文，姓名、公司、邮箱保留原文。页面可查看原始识别文字，核对后分别保存到客户或展会记录。真实名片、手写样本与手机真机待验收 |
| 历史摘要 | 超出最近窗口后分批压缩早期原文，保存覆盖范围/版本，失败降级；真实摘要质量待验收 |
| 公司公开信息调查 | 客户详情手动触发公开网页检索，显示相关候选链接并尝试读取部分网页；DeepSeek 整理带来源编号的初步线索，与客户资料分开保存。真实客户匹配质量待验收 |
| 部署准备 | Linux 镜像、Compose/Caddy、就绪探针和清理定时模板已提供；公网部署待执行 |
| 后续工作 | 真实模型/转写/摘要验证、手机真机验收、生产部署；其他环境旧录音对象需迁移清理 |

本地 CPU 语音识别的 [基准与模型准备](experiments/faster-whisper-cpu/README.md)已接入产品转写入口；[离线 HTML 流程图](docs/学习笔记/10_本地Whisper转写.html)解释实现。真实展会录音质量仍待验收。

## 试用阶段拟验证：AI 公司公开信息调查

用户确认客户资料后，可在客户详情中**主动发起**一次公司调查。系统只用已确认的公司名称和国家搜索公开网页；无相关链接时改写查询再试一次。相关候选链接会展示出来，并尝试读取最多 3 个公开 HTTPS 网页；读不到时仍保留链接，明确标注状态。DeepSeek 对找到的证据做初步整理，不能证明这些链接都属于同一家公司，用户需打开页面核对国家、官网和名片。调查结果单独保存，不自动覆盖客户资料，也不判断“公司可靠/值得合作”。当前没有候选公司身份确认或已核对官网输入。

这项实验要回答的是：销售人员是否愿意点击、是否找对公司、哪些信息真正帮助准备跟进，以及相对人工搜索节省多少时间。每轮搜索最多等待 25 秒，最多两轮；候选网页分别最多等待 8 秒。每客户 24 小时最多 3 次、每账号最多 20 次成功或证据不足的调查。**当前百炼账户返回 `Arrearage`，改版后的真实联网闭环尚未验收**；恢复账户后还需用真实展会客户核对准确率。它属于公开网页查找与来源核对，不要求先建立 RAG 知识库。

## 后续产品方向

| 阶段 | 计划探索的能力 | 要解决的问题 |
|---|---|---|
| 完善现场记录 | 名片与手写识别的真实场景验收、图片/报价/产品资料附件、接待时间、标签、待办提醒、多语言翻译 | 减少一条客户线索的信息分散和遗漏；其中图片识别入口已部分实现，其余不代表已完成 |
| AI 增值能力 | 在手动公司调查实验基础上评估批量调查、客户优先级判断、跟进建议、中/英/法跟进内容 | 帮助销售人员决定先联系谁、如何跟进；当前尚无自动评分或批量调查 |
| 团队与系统连接 | 多人协作、权限、客户状态与跟进历史、CRM/ERP 导入导出或 API | 支持更成熟的团队使用已有业务系统；当前只有个人账号与 Excel 导出 |

例如，销售人员记录一位法国里昂的美容设备经销商：有三家店，对电动美容床感兴趣，询问 20 台价格，目前从意大利进货，明年可能换供应商，并要求发送目录和报价。**未来**的优先级功能可以依据主动询价、潜在数量、采购计划和更换供应商意向，建议优先跟进，并列出这些依据供销售人员核对。当前版本可保存和整理这些事实，但**不会自动给出“高优先级”结论**。

## 商业模式与待验证假设

小型参展商可能不是全年高频使用，因此计划比较单展会套餐、按记录量计费和年度会员；公司调查、评分与自动跟进等能力可作为增值服务，企业版再考虑协作与系统对接。这些只是商业假设，**当前没有上线收费功能或验证定价**。

需要通过真实参展用户回答的问题包括：语音是否愿意持续使用、是否明显减少漏记和整理时间、哪些字段与优先级依据真正有用、客户愿意为记录效率还是 AI 增值能力付费，以及不同行业能否共用核心流程并通过模板适配。产品路线会以试用结果调整，不把规划表当成已交付功能。

## 技术栈与目录

前端使用 Next.js、React、TypeScript；后端使用 Python、FastAPI、Pydantic、SQLAlchemy/Alembic；AI 使用 LangChain，可选 OpenRouter、DeepSeek 官网或 Ollama；身份和数据库使用 Supabase。语音由本地模型一次性转写，旧版私有 Storage 只用于历史对象清理。后端采用模块化单体，业务用例与数据库、模型适配器分开，核心实现附中文说明与 .NET 类比。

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
- 新录音不写入 Storage、数据库或临时音频文件；旧版部署的录音对象需按下文运行一次清理命令。
- 图片识别复用后端 `DASHSCOPE_API_KEY`（北京地域）：先调用 `qwen-vl-ocr` 读取文字；存在待转换内容时，再调用较轻的 `qwen-flash` 将国家、城市、字段标签等转为简体中文。只有字段标签明确为中文且遮罩专有值后无外语字母的卡片才跳过第二次调用，避免把日文汉字误判成中文。姓名、公司、邮箱、网址和号码通过占位符保留原样；转换失败时填入 OCR 原文并提示人工核对。页面保留原文对照，混合语言图片仍需两次模型调用及相应等待。API 日志以 `image_recognition_timing` 分别记录 OCR 和转换耗时，不记录图片或原文。单张图片上限 5 MB，上传只用于本次识别，不写入应用 Storage 或数据库；文字只有点击保存才进入客户历史。供应商会收到图片内容和需转换的识别文字，请按实际数据使用要求决定是否上传。
- 公司调查使用独立网页搜索（`ddgs`）查已确认的公司名称和国家，再尝试读取最多 3 个公开 HTTPS 网页，最后用后端 `DEEPSEEK_API_KEY` 调用 DeepSeek 整理证据；不调用百炼模型。先执行 Alembic `0010` 迁移。DeepSeek 密钥为空或整理失败时仍显示可核对的候选链接。网页读取不跟随重定向、不读取私有地址；来源与初步整理存在 `app.company_research`，删除客户时级联删除；不写入 Excel 和客户已确认字段。搜索服务也可能限制请求，遇到“网页搜索暂不可用”可稍后重试。真实同名公司仍需人工核对官网与国家。
- 仓库保留 npm、uv 和导出的 Python 依赖锁文件，以便复现开发环境。详细操作与当前限制见下文。

## 开发状态说明

当前实现 **M0/M1、M2 文字流程与 M3 客户追加/公共记录/滚动摘要代码**：账号、展会、原文持久化、公共记录删除与显式客户选择、LangChain/OpenRouter 适配器、草稿编辑/确认、客户内增量合并和 Excel。数据保存在本机 Docker PostgreSQL。M4 录音默认交给本地 Whisper 转写，也可配置百炼；人工核对后才保存文字，不保留应用录音对象。百炼已用示例音频完成真实调用和浏览器闭环；真实展会录音效果仍未验收。文字模型、长历史摘要和手机真机仍需更多实际场景验证。

验证结果与兼容性说明见[开发记录](docs/开发记录.md)。本地邮件进入开发收件箱，不发送到外部邮箱；云端部署和手机真机仍待后续验收。

## 已验证的开发环境

- Python 3.13.9，依赖由 uv 锁定；可使用已有 Conda 环境，**不要用 `uv sync` 清理共享 Anaconda base**。
- Node.js 24；项目安装脚本下载 24.21.0 到被忽略的 `.tools/`，启动脚本仅修改当前终端 PATH，也支持已有 Node.js 24。
- 本地基础设施使用 Docker Desktop 与项目锁定的 Supabase CLI。
- 仅健康联调页无需模型凭证和数据库；账号及业务流程需要本地 Supabase。AI 草稿需配置所选的 OpenRouter、DeepSeek 官网或本地 Ollama 模型。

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

### 一次性录音转写（M4 部分实现）

展会随手记和客户页均可点击“开始录音”；停止后经鉴权把音频一次性发到本地 API，校验格式/时长并调用所选转写适配器。默认是本地 Whisper small CPU INT8；配置百炼后音频会发送给阿里云北京地域处理。API 不创建录音数据库行、Storage 对象或临时音频文件；识别成功或失败后，网页都丢弃本次录音。没有录音回听、下载和刷新恢复，失败需重录或改用文字。开发 `/dev/audio` 只检查麦克风，停止后也立即丢弃。

录音按钮旁有可展开的口述清单，提示新客户的身份、产品、数量、价格、交付和跟进信息。转写成功后在当前页核对文字，点击“保存核对文字到会话”才进入数据库；未保存的转写文字刷新即丢失。客户页保存录音文字后自动发起一次 AI 整理，成功后仍需人工核对确认；整理失败时原文已保存，可点“整理 / 重试”，不会重新调用语音转写。展会随手记需先选择客户或仅留作笔记，不自动整理。公共记录可二次确认删除；已分配到客户的副本独立保留。音频不发送 Groq；即使环境变量选择 `groq`，一次性转写入口也会拒绝请求。旧持久化上传、对象转写和下载 API 返回 410。

默认 `STT_PROVIDER=local_whisper`。先用 `experiments/faster-whisper-cpu/prepare_model.py` 从 Hugging Face 准备固定修订版模型到 `.tools/models/faster-whisper-small`，本地 Compose 只读挂载到 `/models/faster-whisper-small`；Windows 直接运行后端时设置 `STT_LOCAL_MODEL_PATH` 为本机绝对目录。`STT_LOCAL_THREADS` 默认 4，`STT_LOCAL_LANGUAGE` 默认 `zh`，可设 `en` 或 `auto`。每段最多 3 分钟、10 MB；服务端通过独立 PyAV 子进程验证 WebM/MP4/Ogg 的真实时长，模型子进程从 stdin 读音频字节。

要使用百炼，在百炼**北京地域**创建 API Key，填入被 Git 忽略的 `backend/.env`：`STT_PROVIDER=dashscope_fun_asr`、`DASHSCOPE_API_KEY=你的密钥`，然后重建/重启 API：`docker compose --env-file .tools/compose.env up -d --build --wait api`。直接运行后端时也读取同一 `backend/.env`。百炼 HTTP 非实时入口使用 `fun-asr-realtime`，把 WebM/MP4/Ogg 录音以 Base64 发给供应商；不使用公开音频 URL，也不在应用中保存音频。非北京地域的密钥不可用于此入口，云端对音频的处理与保留按阿里云政策执行。2026-10-11 已用示例音频完成真实 API 调用和浏览器录音闭环；费用、真实展会噪声和手机真机仍需验收。详见 [ADR 0011](docs/adr/0011-一次性本地转写且不留存录音.md)和 [ADR 0012](docs/adr/0012-百炼可选云端转写.md)。[百炼接口文档](https://help.aliyun.com/zh/model-studio/non-real-time-speech-recognition-for-fun-asr-realtime)。

2026-10-12 起，网页调用 `POST /api/v1/conversations/{id}/transient-transcription?stream=true`，以 SSE 接收百炼可能逐步更新的文字；本地 Whisper 仍在完成后返回一次。服务端先鉴权和校验音频，`partial` 只用于屏幕预览，只有 `succeeded` 才可核对保存；`failed` 会清除预览。旧 JSON 接口仍可用。该方式仍在停止录音后上传整段音频，目标是缩短首次见到文字的等待，实际样例暂未观察到提前出字，并不等同边录边识别。网页和 API 改动后同时重建：`docker compose --env-file .tools/compose.env up -d --build --wait api web`。见 [ADR 0013](docs/adr/0013-一次性录音的流式转写预览.md)。

升级旧版部署时，先部署已关闭旧上传的 API，再在 `backend/` 执行 `python scripts/purge_legacy_audio.py` 预览计数，确认环境后执行 `python scripts/purge_legacy_audio.py --apply`。默认仅允许本机 Supabase，远程环境还需显式 `--allow-remote`；需要管理数据库 URL 和仅后端可见的 `SUPABASE_STORAGE_KEY`。脚本通过 Storage API 删除旧 bucket 对象，确认对象数为零后封锁旧元数据，保留文字消息和原始转写文本。本机 2026-10-10 执行后对象数为零；其他环境、外部备份和已导出的旧录音需分别检查，不能因本机结果视为已清除。

在 `apps/web/` 执行 `npx.cmd playwright test tests/audio-recorder.spec.ts tests/health.spec.ts` 检查设备页。设置 `$env:TEST_LOCAL_SUPABASE='1'` 后执行 `npx.cmd playwright test tests/audio-transient.spec.ts` 检查一次性转写 UI；测试用 Edge 合成设备和 HTTP 转写替身，不代表真实展会噪声或手机真机。后端 `tests/test_transient_transcription.py` 验证鉴权、无 Storage 写入及旧上传关闭。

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

进入展会后，顶部导航的“客户记录”和“展会随手记”分别打开独立页面。客户记录页一行显示一家公司，只读列出公司、国家、联系人、产品或需求和状态；手机窄屏显示公司、国家、联系人和操作。列表每页 20 条，可用页码、上一页/下一页切换；搜索框按当前展会已确认资料中的公司、国家、联系人、产品和需求匹配，提交后从第 1 页显示结果。未确认客户没有这些资料，仍可在未搜索的列表中查看。点击“查看”进入客户详情，可以查看完整资料、继续补充、编辑已确认资料或删除。列表中的“删除”也提供二次确认；删除会移除该客户及其原文、草稿和处理记录。展会随手记位于 `/exhibitions/{id}/notes`，输入原文并保存后刷新仍可查看。每条记录可选择“创建新客户”、当前展会已有客户或“仅留作展会笔记”。选择客户后进入客户详情，点击“整理 / 重试”，再核对草稿；缺模型配置仍保留原文。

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

- [图解学习笔记：把这个项目看明白](docs/学习笔记/index.html)：推荐先读。找到文件后双击，用浏览器离线打开；覆盖文字、一次性语音转写、图片识别、公司公开信息调查等当前流程，含四组固定数据交互演示、代码对照和打印/PDF 入口，无需启动项目。GitHub 文件页可下载原始 HTML 后打开。
- [开发规则](AGENTS.md)
- [技术方案](docs/技术方案与后端架构_V0.1.md)
- [开发计划](docs/前后端开发计划_V0.1.md)
- [开发记录](docs/开发记录.md)
- [架构决策](docs/adr/README.md)

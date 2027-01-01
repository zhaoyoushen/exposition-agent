# 局域网 HTTPS 真机测试（零费用）

适用：EA-04 的本地/局域网部分。手机浏览器只在 HTTPS（安全上下文）下开放麦克风、`navigator.storage.persist()` 等能力，普通 `http://192.168.x.x:3000` 的结果不能代表真机行为。公网 staging 已推迟；这里不需要域名、云服务器或云端 Supabase，也不引入付费服务。

- **主方案**：开发机上的 Caddy 用自带本地 CA（`tls internal`）为局域网 IP 签发证书，手机安装一次根证书后访问 `https://<局域网IP>:8443`。
- **后备方案**：Cloudflare 临时隧道（无需账号/域名），用于不方便安装证书的设备，只能用虚构数据。

真机日从头到尾的步骤（单独的目录和数据库、账号、造故障、重置）见[真机日操作手册](./真机日操作手册.md)；检查项和结果表见 [EA-04 真机检查清单](./EA-04真机探测清单.md)。

> **⚠ 只在可信 Wi-Fi 上使用局域网模式（自家/办公室、知道有哪些设备）。绝不在展会现场、酒店、咖啡店或任何公共/访客网络上使用。**
> 本地开发栈使用 Supabase CLI 公开的默认数据库密码和密钥。只要同一 Wi-Fi 上能连到开发机，别人就可能读数据库、看测试邮件并接管账号。启动脚本会做端口自检（第 2.1 节），但自检和网关限制都不能替代“只在可信网络使用”。真机日开始前必须通过[探测清单](./EA-04真机探测清单.md)的三条进入条件。

## 1. 结构

```
手机/PC 浏览器 ──HTTPS──▶ Caddy 网关 (局域网IP:8443, 本地 CA 证书)
                             ├─ /api/v1/*  → api:8000 (FastAPI)
                             ├─ /auth/v1/{token,signup,user,logout,recover,verify,resend}（原始路径逐字匹配）
                             │             → 宿主机 Supabase (host.docker.internal:54321)；其他 /auth/v1/* 一律 404
                             └─ 其他        → web:3000 (Next.js)
手机 ──HTTP──▶ 局域网IP:8081/caddy-root.crt   （只提供公开根证书）
```

- 独立 Compose 项目 `exhibition-leads-lan`（[deploy/compose.lan.yaml](../../deploy/compose.lan.yaml)、[deploy/Caddyfile.lan](../../deploy/Caddyfile.lan)），不替换 `http://127.0.0.1:3000` 的开发栈，两者共用同一本地 Supabase 和数据库。API 不发布宿主机端口。
- web 镜像用 `NEXT_PUBLIC_SUPABASE_URL=same-origin` 单独构建（`exhibition-leads-web:lan`）：浏览器把当前页面地址当作 Supabase 地址，认证请求走同域 `/auth/v1`，由网关转发（见 `apps/web/src/lib/supabase.ts` 的 `resolveSupabaseUrl`）。原因：手机访问不到开发机的 `127.0.0.1:54321`，而 `NEXT_PUBLIC_*` 在构建时固定，局域网 IP 和隧道域名却每次可能不同。
- **认证路径允许清单**：网关只转发前端 supabase-js 实际使用的认证路径（见上图，按 `apps/web` 中的 `signInWithPassword`、`signUp`、`resetPasswordForEmail`、`updateUser`、`signOut`、`getSession`、`verifyOtp`、`resend` 推出），其他 `/auth/v1/*`（包括 `/auth/v1/admin/*`）一律 404。7 个路径及用途：token（密码登录、refresh_token 刷新）、signup（注册）、user（设置新密码 `updateUser`、读取会话用户）、recover（找回密码）、logout（退出）、verify（提交邮件验证码，只放行 POST；GET 是邮件链接的入口，会把登录凭证放进跳转地址，不转发）、resend（重新发送注册验证码，只放行 POST）；settings、health 前端从不调用。原因：本地 Supabase 的 secret/service_role key 是 CLI 公开的默认值，若网关转发全部 `/auth/v1/*`，任何能访问 8443 或隧道的人都能用它列出用户、改密码、生成登录链接。判定依据是**原始请求 URI**（`{http.request.orig_uri}`，未解码、未清理）：问号前的部分必须逐字等于 7 个路径之一，查询串不限制（`redirect_to` 本来就含 `%2F`）；原始 URI 以 `/auth/v1` 开头（不分大小写）的其他请求由网关直接 404。不能用 Caddy 的 `path` 匹配器——它按解码、清理后的路径判断，转发的却是原始路径，QA 实测 `/auth/v1/admin/users/..%2f..%2ftoken` 曾被当作 `/auth/v1/token` 放行，而 GoTrue 把它解析成 admin 路由。回归测试 `python scripts/test-lan-gateway.py`（只需 Docker）用真实 `Caddyfile.lan` 和记录原始路径的上游桩，对 HTTP/1.1、HTTP/2、局域网与隧道入口发送约 1,400 个未规范化请求，断言认证服务只收到这 7 个逐字路径；CI 在 `deploy/**` 变化时运行。前端新增认证功能（OTP、MFA 等）或升级 Caddy 镜像（固定为 `caddy:2.11.9`）时，必须先更新清单并重新运行该测试。**允许清单生效前不得开启隧道。**
- **CORS**：页面、API、Auth 全部同源，不需要额外 CORS 配置。
- **Cookie**：当前前端把 Supabase 会话存在 `localStorage`，不使用 Cookie，因此没有 Secure/SameSite 设置需要调整；API 用 `Authorization: Bearer` 头。以后若改用 Cookie 会话，HTTPS 入口已满足 `Secure` 要求。
- **Auth 跳转白名单不变**：手机上用邮箱+密码登录，密码登录不经过跳转白名单。`supabase/config.toml` 刻意**不**加入通配主机（如 `https://**:8443`、`https://*.trycloudflare.com`）：通配会让攻击者可控的主机进入跳转白名单，若该配置被推到云端项目就是开放跳转/令牌泄露风险。注册确认和找回密码用邮件里的 6 位验证码，也不经过跳转白名单，在手机上能走完；本地的验证码要在电脑上看，做法见第 2 节“注册、确认和找回密码”。

## 2. 一条命令启动

前提：已按根目录 README 完成依赖安装和本地 Supabase 初始化，Docker Desktop 已打开，手机和电脑连同一 Wi-Fi。在仓库根目录执行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-lan-https.ps1 -Python python
```

脚本会：启动/迁移本地 Supabase（不重置数据）→ 生成 `.tools/compose.env` → 构建并启动 api、web、gateway → 导出根证书到 `.tools/lan-https/caddy-root.crt` → 打印应用地址、证书下载地址和 SHA-256 指纹。

| 参数 | 作用 |
|---|---|
| `-Python` | Python 的路径。不写时，有 `backend/.venv` 就用它，没有才用 PATH 里的 `python`。 |
| `-LanIp 192.168.1.20` | 指定局域网 IP。默认自动选择“有默认网关、已连接”的网卡的私网 IPv4；有多个时会提示并取第一个。 |
| `-SkipInfra` | Supabase 已在运行时跳过 `start-infra.ps1`。 |
| `-Tunnel` | 同时启动 Cloudflare 临时隧道（见第 5 节）。 |
| `-Down` | 停止此栈。不删除证书卷，手机上的根证书继续有效。启动失败后（例如端口被占用）先执行一次 `-Down` 清理残留容器再重试。 |
| `-DeviceTest` | 真机测试启动方式：转写和 AI 用固定的虚构结果，录音留底供 QA 检查（见 2.2 节）。 |
| `-SkipExposureCheck` | 跳过 Supabase 端口自检（默认关闭）。只在确知网络可信且隔离时使用，真机日进入条件不允许跳过。 |

常用排查：

```powershell
$env:LAN_IP = '192.168.1.20'   # 与启动时相同
docker compose --env-file .tools/compose.env -f deploy/compose.lan.yaml ps
docker compose --env-file .tools/compose.env -f deploy/compose.lan.yaml logs --tail 100 gateway web api
```

注意：

- **固定局域网 IP**。浏览器的本地存储（IndexedDB、localStorage 会话）按“协议 + 主机 + 端口”隔离；IP 变了就是另一个网站，未同步内容和登录状态都看不到。测试期间请在路由器上给电脑做 DHCP 保留，或每次用 `-LanIp` 指定同一地址。
- **防火墙**：Docker Desktop 安装时通常已添加入站允许规则（本机实测“Docker Desktop Backend”对公用网络也是允许），所以**不要指望 Windows 防火墙默认挡住任何东西**。手机打不开 8443 时先在电脑浏览器访问 `https://<IP>:8443`，再检查路由器的“AP 隔离/访客网络”。
- 端口 8443、8081 写死，只绑定在局域网 IP 上。
- **注册、确认和找回密码**：邮件里只有 6 位验证码，没有链接（EA-SEC-06），10 分钟有效。本地 Supabase 发出的邮件只能在电脑上的 Mailpit（http://127.0.0.1:54324）查看，所以由看着电脑的人把验证码告诉拿手机的人：
  - 注册：在手机上提交注册，页面换成“输入验证码”，填 Mailpit 里最新一封的验证码，手机就登录了。
  - 不方便看邮件时，也可以在电脑上（仓库根目录，本地 Supabase 在运行）用命令确认：

    ```powershell
    uv run --project backend python scripts/confirm-local-user.py --email <注册用的邮箱>
    ```

    输出只有一行：`confirmed: <邮箱>`（已确认）、`already confirmed: <邮箱>`（之前已确认，没有修改）或 `email not found: <邮箱>`（没有这个账号，退出码 1；检查邮箱拼写，大小写不影响）。如果 stderr 输出一行 `error: ...`、退出码 2，说明命令没能完成工作（例如邮箱参数里有空白、控制字符或看不见的字符（零宽空格、从右到左标记等），命令行参数写错，本地 Supabase 没启动，管理接口返回了看不懂的内容，或者中途按了 Ctrl+C），这时不要对账号是否已确认做任何假设，按提示处理后重新运行。以 `-` 开头的邮箱要写成 `--email=-x@example.test`。真实账号的邮箱都是 ASCII（Auth 服务不接受中文、emoji 等邮箱）；如果打错成非 ASCII 的邮箱，在中文 Windows 的 PowerShell 里把输出收进变量或管道（例如 `| Out-String`）时，回显的邮箱会显示成乱码，退出码不受影响，直接显示在窗口里也正常。命令通过本地 Auth 服务的管理接口（直接连 `127.0.0.1:54321`，不经过局域网网关）只把邮箱标记为已确认：不登录、不发邮件，不显示密钥；目标不是本机回环地址（127.0.0.1、::1；`localhost` 也拒绝）时拒绝运行。运行命令后，邮件里的验证码就不再有效了。确认后在手机上用密码登录。
  - 忘记密码：在手机上点“忘记密码”，填邮箱，输入 Mailpit 里最新一封的验证码，然后设置新密码，保存后直接进入应用。验证码在哪台设备上输入，哪台设备就登录，所以不要在电脑上替同事输入。

### 2.1 Supabase 端口与启动自检

Supabase CLI（本仓库 2.117.0）没有“只绑定本机”的配置项或启动参数，它发布的端口（54321 Auth/REST 网关、54322 数据库、54324 邮件收件箱，启用时 54323 Studio）默认监听**所有网卡**，同一 Wi-Fi 上可以直接访问。因此 `start-lan-https.ps1` 在启动网关前检查：

- 当前 Supabase 项目（`SUPABASE_PROJECT_ID` 或 `supabase/config.toml` 的 `project_id`）的容器是否把端口发布在 `0.0.0.0`/`[::]`；
- 如果是，是否存在覆盖这些端口、对域/专用/公用全部网络类型生效的 Windows 防火墙**入站阻止**规则。

两者都不满足时脚本拒绝启动并说明原因；`-SkipExposureCheck` 可以跳过（默认关闭）。自检只能证明“端口只在本机监听”或“阻止规则存在”，**不能证明防火墙真的挡住了**：开发机访问自己的局域网 IP 不经过入站规则，必须按清单进入条件 EC2 用另一台设备验证。

**必做前置步骤（每台用于局域网模式的开发机各做一次）：添加防火墙阻止规则。** owner 2026-12-22 决定采用此方案（方案 3），同日扩展到测试栈端口段。需要**管理员权限**；只影响本机下列 TCP 端口的**入站**连接（来自局域网/其他设备），本机自己访问 `127.0.0.1` 上这些端口、开发栈 `http://127.0.0.1:3000` 和容器经 `host.docker.internal` 访问 Supabase 不受影响。换一台开发机使用局域网模式前，必须在那台机器上执行同样的命令。

规则覆盖 21 段端口：
- 开发栈 `54320-54329`；
- 集成测试栈和验证用临时栈的 20 段 `55320-55329`、`55420-55429` … `57220-57229`（端口基数 55300–57200、步长 100，只用末两位 20–29）。`scripts/test-integration.py` 按 worktree 路径哈希在这 20 段中选一段，`--port-base` 只接受这些基数；两个目录落到同一段、或那一段被别的程序占用时，不写 `--port-base` 会自动换到下一个空闲段并打印一行说明（本目录的测试栈已经在运行时沿用它所在的段），写了 `--port-base` 而那一段被占用则直接报出被占用的端口、不换段；手动起验证用的 Supabase 栈（例如用 `SUPABASE_PROJECT_ID` 和 `SUPABASE_*_PORT` 环境变量隔离）也必须选其中一段，如 API `55421`、DB `55422`、Mailpit `55424`。
- 没有用一个大范围（如 55300–57299），因为本机 57100 上有 GlideXService（华硕跨设备屏幕共享）在所有网卡监听，owner 可能需要它在局域网可用；入站阻止不影响本机发起的连接的回包。

以管理员身份打开 PowerShell（开始菜单右键“终端(管理员)”），原样复制执行：

```powershell
# 添加（管理员）：先检查同名规则是否已存在，已存在就不再添加
if (-not (Get-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN' -Group 'exposition-agent LAN test' -Direction Inbound -Action Block -Protocol TCP -Profile Any -LocalPort '54320-54329','55320-55329','55420-55429','55520-55529','55620-55629','55720-55729','55820-55829','55920-55929','56020-56029','56120-56129','56220-56229','56320-56329','56420-56429','56520-56529','56620-56629','56720-56729','56820-56829','56920-56929','57020-57029','57120-57129','57220-57229' }
```

```powershell
# 从旧规则（只有 54320-54329）升级（管理员）：先删除同名规则，再按上面的命令添加
Remove-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN' -ErrorAction SilentlyContinue
if (-not (Get-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN' -Group 'exposition-agent LAN test' -Direction Inbound -Action Block -Protocol TCP -Profile Any -LocalPort '54320-54329','55320-55329','55420-55429','55520-55529','55620-55629','55720-55729','55820-55829','55920-55929','56020-56029','56120-56129','56220-56229','56320-56329','56420-56429','56520-56529','56620-56629','56720-56729','56820-56829','56920-56929','57020-57029','57120-57129','57220-57229' }
```

```powershell
# 检查（只读，普通 PowerShell 即可）：应看到 Enabled True、Direction Inbound、Action Block、Profile Any、Protocol TCP，LocalPort 为上面 21 段
Get-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN' | Format-List DisplayName,Group,Enabled,Direction,Action,Profile
(Get-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN' | Get-NetFirewallPortFilter).LocalPort
```

```powershell
# 删除（管理员）：不再使用局域网模式时
Remove-NetFirewallRule -DisplayName 'EA-04 block local Supabase ports from LAN'
```

同名规则重复添加不会出错，也无害；删除命令按 DisplayName 会**一次删除全部同名规则**（owner 的电脑上曾有 3 条相同的旧规则，升级时已一并删除，现在只有 1 条）。

启动脚本按这个 DisplayName 识别规则，全部满足才通过，否则拒绝启动并逐条说明原因和对应命令（缺规则→添加命令；规则无效→替换命令；某个栈的端口不在 21 段内→该栈的项目名、端口和 `npx supabase stop --project-id <项目名>`，这时问题不在防火墙规则。**停之前先确认没人在用**：这条命令按项目名停止，不管栈是从哪个目录启动的；名字是 `exhibition-leads-test-<哈希>` 的栈可能是另一个工作目录里正在运行的集成测试，停掉它那次测试就失败了，脚本在给出命令时会提醒）：① 期望的 Supabase 项目（`SUPABASE_PROJECT_ID` 或 `config.toml` 的 `project_id`）正在运行——没运行或运行的是别的项目名时不会静默通过；② 规则启用、入站、阻止、对全部网络类型生效、TCP 端口覆盖全部 21 段，且**没有附加限制**（本地/远程地址、远程端口、网卡、网卡类型、程序、服务都必须是 Any——带限制的规则只挡部分流量）；③ 当前网络类型对应的 Windows 防火墙配置文件处于启用状态；④ **所有**正在运行的 Supabase 栈（开发、集成测试、验证用，不只当前项目）发布在所有网卡上的端口都在这 21 段内；⑤ 组策略没有让防火墙忽略本机创建的规则：当前网络类型的 `AllowLocalFirewallRules` 是 `False` 时（公司电脑上常见），规则查得到、显示为启用，但不生效，脚本拒绝启动——需要管理员通过组策略下发同样的阻止规则，或换一台没有这条策略的电脑；用 `Get-NetFirewallProfile -PolicyStore ActiveStore | Select-Object Name, Enabled, AllowLocalFirewallRules` 查看。阻止规则优先于 Docker Desktop 的允许规则。规则是否真的挡住了，**只能用手机验证**（清单进入条件 EC2：同一 Wi-Fi 的手机打开 `http://<局域网IP>:54321`、`:54323`、`:54324` 必须失败；54322 用另一台设备检查）。

备选（方案 2，未采用）：Docker Desktop → Settings → Docker Engine，在 JSON 中加入 `"ip": "127.0.0.1"`，Apply & restart。之后所有未指定地址的容器端口都只监听本机（影响本机所有 Docker 项目，重启会停掉正在运行的容器）；`deploy/compose.lan.yaml` 显式绑定局域网 IP，不受影响。单容器实测：绑定 127.0.0.1 的端口从局域网 IP 连接被拒绝，容器经 `host.docker.internal` 仍可访问。采用方案 2 时自检会看到端口不再监听所有地址而直接通过。

### 2.2 真机测试启动方式（`-DeviceTest`，EA-DEVICE-01）

用来检查手机录的音有没有丢开头或结尾。正式应用不保存录音，也没有回听，所以要用这种方式启动。和平时不同的地方：

- **转写**：返回固定的文字，不听录音内容，不联网，也不需要准备 Whisper 模型。只有最后的录音编号会变，它是录音文件 SHA-256 的前 6 位：同一段传了两次，编号相同；录了两次，编号不同：

  > 【真机测试固定文字，不是录音内容】客户 Lena Vogt，德国不来梅 Nordlicht Haushalt GmbH 的采购负责人，想要 500 个帆布袋，下一步寄样品。录音编号 a1b2c3。

- **AI**（整理、补充、历史摘要、名片整理、跟进邮件）：返回固定的虚构结果，不联网。`backend/.env` 里的供应商和密钥在这种方式下不起作用，不会产生费用。
- **拍名片**：打开。不识别照片，总是返回同一张虚构名片。
- **录音留底**：服务器收到的录音原样写进你指定的目录。写文件在格式检查和时长检查之前，所以打不开的录音也会留下。

> **应用里的“数据去向说明”仍然写着不保留录音，在这种方式下不成立。** 开始前告诉每个拿手机的人：录音会存到电脑上，只能说虚构内容，不要录到旁边的人。QA 检查完就删掉整个目录。

- **数据库**：单独的一套，由脚本固定，不用自己设环境变量，不碰日常开发的那一套：

  | 项目名 | 登录服务 | 数据库 | 邮件收件箱（看验证码） |
  |---|---|---|---|
  | `exhibition-leads-phone` | 57221 | 57222 | http://127.0.0.1:57224 |

启动（在真机日单独克隆的目录里）：

```powershell
$env:DEVICE_TEST_AUDIO_DIR = 'C:\ea-device-audio'      # 绝对路径，必须在仓库之外；没有会自动创建
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-lan-https.ps1 -LanIp 192.168.x.x -DeviceTest
```

**留底目录不能放在会自动同步到云端的文件夹里**（OneDrive、iCloud、百度网盘等，Windows 的“文档”和“桌面”也可能在同步），否则录音会传出去。就用 `C:\ea-device-audio`：脚本只检查路径是不是在仓库里，认不出同步文件夹，也认不出指向仓库的目录链接。

启动成功后会打印两行黄色警告和当天要用的东西：应用地址、看验证码的地址、留底目录、停止命令。没有这些，就不是真机测试方式。

- 先在电脑上彩排：把 IP 换成 `127.0.0.1`（只有加了 `-DeviceTest` 才允许），在电脑浏览器里打开 `https://127.0.0.1:8443`。
- 停止：`-DeviceTest -Down`，同时停掉这一套数据库，数据保留。
- 脚本拒绝启动时什么都没有改，按它说的处理：
  - `backend/.env` 指向别的数据库端口：这个目录在用另一套数据库，换一个新克隆的目录；
  - `SUPABASE_PROJECT_ID` 设成了别的名字：删掉这个变量；
  - 57220–57229 有端口被占用：停掉占用它的程序或测试栈。
- 在另一个窗口里手动运行 `confirm-local-user.py`、EC1 命令或 `supabase status` 时，先在仓库根目录设这个变量，它们才找得到这一套（只设 `SUPABASE_PROJECT_ID` 不够，端口会不对）：

  ```powershell
  $env:SUPABASE_WORKDIR = '.tools\supabase-device'      # Git Bash：export SUPABASE_WORKDIR=.tools/supabase-device
  ```

- 文件名是收到时的 UTC 时间加扩展名，例如 `20270102T091530123456Z.webm`，没有账号信息。同一段录音重传一次就多一个文件。一分钟上传超过 20 次时服务器会让手机稍后再传（429），被挡回的那次也留了文件，所以同一个编号有两个文件不一定是手机的问题。
- 扩展名来自手机上传时写的格式：`.webm` 或 `.mp4`。其他格式（例如电脑 Firefox 的 ogg）和超过 10 MB 的不留。
- iPhone 的文件是 `.webm`，说明它走了每秒一块的分块录音；是 `.mp4`，说明是停止时一次写入。
- 除了上面两种不留的情况，没有文件就说明录音没有完整传到服务器。每存一个文件，API 日志有一行 `device_test_audio_saved`，写着文件名、录音编号和字节数。要把列表里的一条和文件对上，在电脑上算编号：

  ```powershell
  Get-ChildItem $env:DEVICE_TEST_AUDIO_DIR -File | Get-FileHash | ForEach-Object { $_.Hash.Substring(0, 6).ToLower() + '  ' + (Split-Path $_.Path -Leaf) }
  ```

- 写不进去（例如磁盘满）时，这次上传会失败，录音还在手机里，可以重试；目录里可能留下半个文件。判断录音缺结尾之前，先在 API 日志里找到这个文件的 `device_test_audio_saved`，并核对字节数；没有这一行的文件不算。
- 要造出一条“转写失败”（检查“改为打字”和连续快点两下）：在留底目录里建一个叫 `FAIL_NEXT` 的空文件，下一段录音转写失败一次，文件随即自动删除，之后恢复正常。这段录音照样留底。再要一条就再建一次：

  ```powershell
  New-Item -ItemType File -Path (Join-Path $env:DEVICE_TEST_AUDIO_DIR 'FAIL_NEXT')
  ```

  用命令建，不要用记事本（会变成 `FAIL_NEXT.txt`，不起作用）。服务器解不开的录音本来就会被拒绝，不会用掉这个文件。
- 这个目录只用于真机测试。漏写 `-DeviceTest`，或在这里运行 `start-infra.ps1`、`start-compose.ps1`、`configure-local.py`，都会拒绝，什么都不改。**不要在这里直接运行 `npm run infra:start`**：它不经过检查，会启动日常开发的那一套数据库。
- 启动到一半失败：先运行 `-DeviceTest -Down` 再启动。还没启动过容器时它只停数据库。它也失败时，运行 `npx supabase stop --project-id exhibition-leads-phone`（数据保留）。
- 镜像用单独的标签 `exhibition-leads-api:device-test` 和 `exhibition-leads-web:device-test`，不覆盖平时用的镜像。

生产环境开不了：替身代码在 `backend/device_test/`，不进镜像；正式应用没有打开它的配置项；`APP_ENV` 不是 development 或 test 时这个入口拒绝启动。

## 3. 安装根证书

**必做：核对指纹。** 先在电脑上记下脚本打印的 `Root CA SHA-256` 指纹；在手机上安装/信任前，打开证书详情核对 SHA-256 指纹与电脑上完全一致、名称为 “Caddy Local Authority - ... ECC Root”。不一致（例如下载被同一 Wi-Fi 上的他人篡改）就不要安装，删除文件后重新下载。iOS：描述文件 →“更多详细信息”→ 证书 → SHA-256 指纹；Android：安装后在“用户凭据/受信任的凭据 → 用户”点开证书，详情中显示 SHA-256 指纹（部分机型只显示 SHA-1，此时对照脚本同时打印的 `Root CA SHA-1`）。

指纹是**证书内容**的哈希，不是 `.crt` 文件的哈希。需要在电脑上自行复算时用 `certutil -dump .tools\lan-https\caddy-root.crt`（看 `Cert Hash(sha256)` / `Cert Hash(sha1)`）或 `openssl x509 -in .tools/lan-https/caddy-root.crt -noout -fingerprint -sha256`；**不要用 `certutil -hashfile`**，它算的是 PEM 文本文件的哈希，永远与手机上显示的不一致。

> **安全提示**：这个根证书的私钥保存在开发机 Docker 卷 `exhibition-leads-lan_caddy_lan_data` 中，没有名称限制，理论上能为任何网站签发手机会信任的证书。只装在专门的测试手机上，**不要装在测试人员日常使用的手机上**；不要分享私钥或卷；测试结束后**必须**按第 4 节删除。

### iOS / iPadOS（Safari）

1. 必须用 **Safari** 打开 `http://<局域网IP>:8081/caddy-root.crt`（其他浏览器无法安装描述文件），提示“此网站正尝试下载一个配置描述文件”时选“允许”。
2. 打开“设置 → 通用 → VPN 与设备管理”，在“已下载的描述文件”里点该证书 → “安装”，输入锁屏密码确认。可在详情中核对 SHA-256 指纹。
3. **启用完全信任**（容易漏掉）：“设置 → 通用 → 关于本机 → 证书信任设置”，打开该根证书的开关。
4. 在 Safari 打开 `https://<局域网IP>:8443`，地址栏不应出现“不安全”警告。

### Android（Chrome）

1. 用 Chrome 打开 `http://<局域网IP>:8081/caddy-root.crt` 下载证书。Android 11 起不能从浏览器直接安装 CA，下载后需在设置里安装。
2. “设置 → 安全 →（更多安全设置）→ 加密与凭据 → 安装证书 → CA 证书”，确认警告后选择下载的文件。不同厂商菜单名称略有差异，可在设置里搜索“CA 证书”。设备必须设置锁屏密码。
3. Chrome 信任“用户添加的 CA”（多数其他 App 默认不信任，不影响本测试）；系统会长期显示“网络可能受到监控”的通知，属正常现象。若 Chrome 仍报证书错误，完全关闭 Chrome 后重开。
4. 用 Chrome 打开 `https://<局域网IP>:8443`。

### 电脑浏览器（可选）

电脑上直接访问时可以接受一次证书警告继续；若要像手机一样完全信任，可用 `certmgr.msc` 把 `.tools/lan-https/caddy-root.crt` 导入“当前用户 → 受信任的根证书颁发机构”，测试后删除。

## 4. 测试后删除证书

- **iOS**：“设置 → 通用 → VPN 与设备管理”，选择该描述文件 → “移除描述文件”。（删除后“证书信任设置”中的条目自动消失。）
- **Android**：“设置 → 安全 → 加密与凭据 → 用户凭据（或“受信任的凭据 → 用户”）”，选择该证书 → 删除/移除。
- **Windows**：`certmgr.msc` → 受信任的根证书颁发机构 → 证书，删除对应 Caddy Local Authority。
- **开发机**：彻底作废这套 CA 时执行 `docker compose --env-file .tools/compose.env -f deploy/compose.lan.yaml down -v`（需先设置 `$env:LAN_IP`），并删除 `.tools/lan-https/`。之后再启动会生成新根证书。

## 5. 后备：Cloudflare 临时隧道

用于不方便安装证书的设备（例如借来的手机）。不需要 Cloudflare 账号、域名或在电脑上安装 cloudflared——隧道作为可选 Compose profile 运行在容器里，只在加 `-Tunnel` 时启动：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\start-lan-https.ps1 -Python python -Tunnel
```

脚本会打印 `https://<随机词>.trycloudflare.com` 地址，手机直接打开即可（公网可信证书，无需安装 CA，也不要求同一 Wi-Fi）。限制和注意：

- **前提：认证路径允许清单已生效**（清单进入条件 EC1：默认 secret key 访问 `<隧道地址>/auth/v1/admin/users` 返回 404）。否则不得开启隧道。
- **隧道把整个应用公开到互联网，完全没有访问控制：任何知道地址的人都能访问**，可以注册账号、登录并调用会产生费用的接口（模型整理、转写）；当前没有按账号限流或调用限额。只在测试进行时开启，测完立刻 `-Down`，并保持百炼控制台的每月消费提醒开启。启动时脚本也会打印这条警告。
- **只用虚构数据**。流量在 Cloudflare 边缘解密再转发到开发机。
- 地址每次启动都随机变化；按第 2 节所述，换地址就是换了一个网站，手机本地存储不会带过去。跨天/刷新恢复类测试请用局域网方案。
- 临时隧道没有可用性保证，Cloudflare 文档注明不支持 Server-Sent Events；百炼转写的流式预览（SSE）可能不显示中间结果，以局域网结果为准。
- 网络速度和延迟受公网影响，不能用于性能指标（EA-05/EA-07 的 P90）。
- 这是 Cloudflare 免费功能，条款或可用性可能变化；它不是项目依赖，不用时不会拉取镜像。

## 6. 本地已验证 / 待真机验证

2026-12-22 在开发机（Windows 11、Docker Desktop、无真手机）验证的内容和结果写在[开发记录](../开发记录.md)。真机部分（iOS 描述文件安装和信任、Android 用户 CA、真实麦克风、锁屏/后台）尚未执行，按[真机探测清单](./EA-04真机探测清单.md)在真机日完成。

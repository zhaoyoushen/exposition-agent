# 0016：局域网 HTTPS 真机测试与同域认证转发

- 日期：2026-12-22
- 状态：已采纳（开发机本地验证通过；手机真机尚未执行）

## 背景

EA-04 需要 iOS Safari、Android Chrome 真机通过 HTTPS 完成录音和本地存储。owner 决定（2026-12-21）：先本地/局域网，所有选择最便宜，公网 staging、域名、云服务器和云端 Supabase 推迟。手机浏览器只在安全上下文（HTTPS）开放麦克风；开发栈是 `http://127.0.0.1:3000`，浏览器直连 `http://127.0.0.1:54321` 的 Supabase Auth，手机都访问不到。

## 备选方案

1. **Caddy `tls internal` + 局域网 IP**（采纳为主方案）：复用 [ADR 0009](./0009-单机容器与HTTPS入口.md) 已有的 Caddy；零费用、数据不出局域网；代价是每台手机安装并信任一次本地根证书。
2. **Cloudflare 临时隧道**（采纳为可选后备）：无需账号/域名、手机无需装证书；但地址每次随机、流量在 Cloudflare 解密、无可用性保证、不支持 SSE。只用虚构数据。
3. mkcert：效果同 1，但需在开发机另装工具，Caddy 已内置 CA，没有额外收益。
4. ngrok 等需要账号的隧道、自购域名 + Let's Encrypt、公网 staging：有账号/费用或已被 owner 推迟。
5. Chrome `unsafely-treat-insecure-origin-as-secure` 标志：iOS Safari 不支持，且不代表真实用户环境。

浏览器访问 Supabase 的方式：

- a. 网关再开一个 HTTPS 端口给 Supabase：跨域，且 `NEXT_PUBLIC_SUPABASE_URL` 要随局域网 IP 重新构建。
- b. **同域转发 `/auth/v1`，构建值 `same-origin` 表示用当前页面地址**（采纳）：同一个镜像适用于任何局域网 IP 和随机隧道域名，无 CORS，只转发 Auth。

## 决定与理由

- 新增独立 Compose 项目 `exhibition-leads-lan`（`deploy/compose.lan.yaml`、`deploy/Caddyfile.lan`）和一条命令的 `scripts/start-lan-https.ps1`。API 通过 `extends` 复用开发栈配置但不发布端口；网关只绑定局域网 IP 的 8443（HTTPS 应用）和 8081（明文下载公开根证书）。不替换 `127.0.0.1:3000` 开发栈。
- 前端 `getSupabase()` 增加约定：构建时 `NEXT_PUBLIC_SUPABASE_URL=same-origin` → 使用 `window.location.origin`。其他值行为不变，公网部署和开发栈不受影响。
- 网关对 `/auth/v1` 使用**允许清单**：只转发前端 supabase-js 实际经网关请求的 token、signup、user、logout、recover（QA 复核后从最初 9 个收窄：verify 的邮件链接不经网关，resend、settings、health 前端不调用），其余（含 `/auth/v1/admin/*`）返回 404。原因：本地 secret/service_role key 是 CLI 公开默认值，转发全部 `/auth/v1/*` 等于把用户管理接口开放给局域网和隧道（QA/架构评审 2026-12-22 实测：修复前默认 key 访问 `/auth/v1/admin/users` 返回 200，修复后经局域网和隧道均为 404）。选允许清单而非拦截 admin，是因为新增的管理类端点不会被漏掉。QA（2026-12-22，a43b68c）发现用 `path` 匹配器时可被编码路径绕过（`/auth/v1/admin/users/..%2f..%2ftoken` 按清理后的 `/auth/v1/token` 放行，却原样转发给 GoTrue）；架构师决定改为对原始请求 URI 做整串正则，问号前逐字等于允许路径之一才转发，不加拒绝清单、不加改写层；Caddy 固定 `2.11.9`，升级或改清单必须重新运行 `scripts/test-lan-gateway.py`（CI 在 `deploy/**` 变化时运行）。**规则：允许清单生效前不得开启隧道**；前端新增认证功能时先更新清单。同时限制方法：token、signup、logout、recover 只允许 POST，user 只允许 GET 和 PUT（2026-12-22 QA 复核追加）。
- Supabase CLI 不支持只绑定本机地址，其端口默认监听所有网卡。启动脚本在启动前自检：端口暴露且没有覆盖它们的全部网络类型入站阻止规则时拒绝启动（`-SkipExposureCheck` 默认关闭）。owner 2026-12-22 选定 Windows 防火墙入站阻止规则 `EA-04 block local Supabase ports from LAN`（组 `exposition-agent LAN test`，TCP 54320–54329，全部网络类型，需管理员，每台开发机各加一次）；自检按该名称和配置判定。备选“Docker 默认绑定 127.0.0.1”未采用，因为它影响整机所有容器并需重启 Docker。同日 QA 发现集成测试栈和验证用栈（55xxx–58xxx）同样监听所有网卡、使用默认超级用户密码，owner 批准把规则扩展为 21 段：54320–54329 加 55320–55329 … 57220–57229（不用一个大范围，以免挡住本机 57100 上的 GlideX）；`scripts/test-integration.py` 的 `--port-base` 只接受 55300–57200 中 100 的倍数，验证用栈也必须用这些段；自检检查所有运行中的 Supabase 栈，不在覆盖段内时点名该栈并给出 `npx supabase stop --project-id <项目名>`。真机日和 M1 的进入条件：允许清单生效、端口收回、手机同 Wi-Fi 访问 54321/54323/54324 失败（54322 由另一台设备验证）、只在可信 Wi-Fi 使用。
- 不修改 Auth 跳转白名单：手机用密码登录不需要它；通配主机（`https://**:8443`、`https://*.trycloudflare.com`）会把攻击者可控的主机放进白名单，若配置被推到云端是严重风险（架构评审 2026-12-22 要求删除）。生产项目白名单只含精确地址，不从仓库 config.toml 推送。
- 根证书安装前必须核对 SHA-256 指纹，只装在测试专用手机上，测试后必须删除。隧道把整个应用公开（可注册、可调用付费接口、暂无限流），只在测试期间开启，测完立即停止。
- 隧道作为 `tunnel` profile 的 cloudflared 容器（固定版本），不加 `--profile tunnel` 不会拉取或运行，不是项目依赖。

## 代价与影响

- 本地根证书无名称限制，私钥在开发机 Docker 卷中；只装在测试手机上，测试后删除（步骤见学习材料）。删除卷会生成新根证书，手机需重装。
- 浏览器存储按源隔离：局域网 IP 或隧道地址变化即为新网站，本地暂存/登录不可见；真机日需固定 IP。
- 本地 Supabase 邮件链接仍指向 `127.0.0.1:54321`，手机上无法完成注册确认/重置密码，需在电脑上注册测试账号。
- 局域网方案依赖路由器允许设备互访（访客网络/AP 隔离会失败）；Docker Desktop 的入站允许规则通常对公用网络也生效，不能指望防火墙默认挡住开发端口。
- 只能在可信 Wi-Fi 上使用，不能在展会现场或公共网络上使用。
- 不改变公网部署方案（ADR 0009）、数据模型、API 或权限。

## 后来的变化（2027-01-01 补记，决定没有变）

- 允许清单现在是 7 个路径：EA-SEC-06 把注册确认和找回密码从邮件链接改成 6 位验证码，前端开始经网关调用 verify 和 resend，两个都只放行 POST。上文的 5 个是 2026-12-22 当时的清单。
- 所以上文“手机上无法完成注册确认/重置密码，需在电脑上注册测试账号”不再成立：手机上可以注册和找回密码，验证码在电脑的 Mailpit 里看。
- 当前用法以[局域网 HTTPS 与证书](../真机测试/局域网HTTPS与证书.md)为准。

## 实施与关联

- 已实现：上述文件与脚本；开发机上验证了局域网 IP 的 HTTPS 证书链、同域 Auth/API 路由、Edge 安全上下文与麦克风权限提示、隧道路由（结果见[开发记录](../开发记录.md) 2026-12-22）。
- 未实现/未验证：手机真机安装证书、真机录音与存储（[EA-04 真机探测清单](../真机测试/EA-04真机探测清单.md)）；公网 staging 仍按 ADR 0009 推迟。
- 使用说明：[局域网 HTTPS 与证书](../真机测试/局域网HTTPS与证书.md)；依据：[Caddy tls internal](https://caddyserver.com/docs/caddyfile/directives/tls)、[Cloudflare Quick Tunnels](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/do-more-with-tunnels/trycloudflare/)。

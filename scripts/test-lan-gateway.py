"""局域网网关 /auth/v1 允许清单的回归测试（EA-04，QA 发现的路径编码绕过）。

做法：用真实的 deploy/Caddyfile.lan 启动 Caddy 网关，把 Supabase、API、web 三个上游
都换成“回显桩”（同样是 Caddy），桩把自己**收到的原始请求路径**写进响应头。
然后用原始 socket 发送**不经任何规范化**的请求行（等价于 curl --path-as-is），断言：

- 凡是到达 Supabase 桩的请求，桩收到的原始路径必须**逐字**属于允许清单
  （不含 %、;、\\、. 段）。只要 Supabase 收到别的路径，就算绕过——
  GoTrue 会自己解码、清理路径，例如 /admin/users/..%2f..%2ftoken 在它那里就是 admin 路由。
- 允许清单内的正常路径仍然到达 Supabase 桩，查询字符串保留（正向对照）。

两个入口都测：HTTPS 8443（局域网，HTTP/1.1 用原始 socket，HTTP/2 用容器内的 curl --http2 --path-as-is）
和 HTTP 8080（临时隧道的内部入口，只有 HTTP/1.1）。另外断言：原始路径以 /auth/v1/ 开头的被拒请求
由网关自己返回 404（不经过任何上游）。
只依赖 Python 标准库和 Docker；不连接真实 Supabase，不需要凭证。

另外两项检查网关不使用正向代理（EA-CLOUD-04），公网的 deploy/Caddyfile 和局域网的 Caddyfile.lan 都查，
因为 CI 只有这个脚本会启动网关：

- 守卫（``proxy_guard``）：用 Compose 文件里的镜像标签对两份 Caddyfile 运行 ``caddy adapt``，
  在结果 JSON 里找出每个 ``reverse_proxy`` 处理器，缺 ``transport.network_proxy.from == "none"`` 就失败。
  查的是 Caddy 实际解析出的配置，不是文件里的字样；以后新加的 reverse_proxy 漏写也会失败。
- 行为（``run_proxy_cases``）：两个网关容器带着 HTTP_PROXY 和 http_proxy（没有 NO_PROXY）启动，
  指向只记录、不转发的诱饵代理。API、页面和一个放行的 /auth/v1 请求都必须由真正的上游回答，
  诱饵必须收到 0 个请求；最后在网关容器里用会读代理变量的 wget 作对照，证明诱饵记得下来。

再检查主机名（``run_host_cases``，EA-CLOUD-06）：两份 Caddyfile 对自己的主机名照常转发，对别的主机名
回 421。Caddy 默认回 200 和空的正文，手机网页曾把它当作“传成功”。HTTP/1.1 和 HTTP/2 都查。

    python scripts/test-lan-gateway.py          # 失败时退出码 1

副作用：启动一个随机名称的 Compose 项目（只绑定 127.0.0.1 随机端口），结束时删除。
"""

from __future__ import annotations

import json
import re
import secrets
import socket
import ssl
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CADDYFILE = ROOT / "deploy" / "Caddyfile.lan"
PROD_CADDYFILE = ROOT / "deploy" / "Caddyfile"


def gateway_image(compose_file: str) -> str:
    """deploy/ 下某个 Compose 文件里 gateway 服务使用的 Caddy 镜像标签。

    从文件里读，不在这里再写一遍：升级 Caddy 时测试用的就是将要部署的那个版本。
    """
    text = (ROOT / "deploy" / compose_file).read_text(encoding="utf-8")
    match = re.search(r"^  gateway:\n(?:    .*\n)*?    image: (caddy:[\w.-]+)", text, re.MULTILINE)
    if not match:
        raise RuntimeError(f"no caddy image for the gateway service in deploy/{compose_file}")
    return match.group(1)


CADDY_IMAGE = gateway_image("compose.lan.yaml")
PROD_CADDY_IMAGE = gateway_image("compose.yaml")
CURL_IMAGE = "curlimages/curl:8.17.0"

# 与 deploy/Caddyfile.lan 的允许清单一致：路径 → 允许的方法（前端实际使用的）。
# Supabase 只允许逐字收到这些路径，且方法匹配。
ALLOWED_METHODS = {
    "/auth/v1/token": {"POST"},
    "/auth/v1/signup": {"POST"},
    "/auth/v1/user": {"GET", "PUT"},
    "/auth/v1/logout": {"POST"},
    "/auth/v1/recover": {"POST"},
    "/auth/v1/verify": {"POST"},
    "/auth/v1/resend": {"POST"},
}
ALLOWED = set(ALLOWED_METHODS)

# 桩：每个上游都把收到的原始 URI 回显在响应头里，并标明自己是谁。
STUB_CADDYFILE = """{
	auto_https off
}
:9999 {
	header X-Stub supabase
	header X-Received-Uri "{http.request.orig_uri}"
	header X-Received-Method "{http.request.method}"
	respond "stub" 200
}
:8000 {
	header X-Stub api
	header X-Received-Uri "{http.request.orig_uri}"
	header X-Received-Method "{http.request.method}"
	respond "stub" 200
}
:3000 {
	header X-Stub web
	header X-Received-Uri "{http.request.orig_uri}"
	header X-Received-Method "{http.request.method}"
	respond "stub" 200
}
"""

COMPOSE = """services:
  stub:
    image: {image}
    command: ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
    volumes: ["{stub}:/etc/caddy/Caddyfile:ro"]
    networks:
      default:
        aliases: [api, web, supabase-stub]
  gateway:
    image: {image}
    environment:
      LAN_IP: 127.0.0.1
      SUPABASE_UPSTREAM: http://supabase-stub:9999
    volumes: ["{caddyfile}:/etc/caddy/Caddyfile:ro"]
    ports: ["127.0.0.1::8443", "127.0.0.1::8080"]
    depends_on: [stub]
  decoy:
    image: {image}
    command: ["caddy", "respond", "--listen", ":8888", "--status", "502", "--header", "X-Decoy: 1", "--access-log"]
  lan-proxied:
    image: {image}
    environment:
      LAN_IP: 127.0.0.1
      SUPABASE_UPSTREAM: http://supabase-stub:9999
      HTTP_PROXY: http://decoy:8888
      http_proxy: http://decoy:8888
    volumes: ["{caddyfile}:/etc/caddy/Caddyfile:ro"]
    ports: ["127.0.0.1::8443", "127.0.0.1::8080"]
    depends_on: [stub, decoy]
  prod-proxied:
    image: {prod_image}
    environment:
      SITE_ADDRESS: ":80"
      HTTP_PROXY: http://decoy:8888
      http_proxy: http://decoy:8888
    volumes: ["{prod_caddyfile}:/etc/caddy/Caddyfile:ro"]
    ports: ["127.0.0.1::80"]
    depends_on: [stub, decoy]
  prod-https:
    image: {prod_image}
    environment:
      SITE_ADDRESS: "https://localhost"
    volumes: ["{prod_caddyfile}:/etc/caddy/Caddyfile:ro"]
    depends_on: [stub]
"""

# 守卫要检查的文件：Caddyfile → (镜像标签, caddy adapt 需要的环境变量, reverse_proxy 处理器至少几个)。
# “至少几个”防的是 JSON 结构变了、一个处理器都找不到却算通过。Caddyfile.lan 文本里 3 处，
# 被两个站点各 import 一次，adapt 之后是 6 个。
GUARDED: dict[Path, tuple[str, dict[str, str], int]] = {
    PROD_CADDYFILE: (PROD_CADDY_IMAGE, {"SITE_ADDRESS": "gateway.test"}, 2),
    CADDYFILE: (CADDY_IMAGE, {"LAN_IP": "127.0.0.1", "SUPABASE_UPSTREAM": "http://supabase-stub:9999"}, 6),
}


def reverse_proxy_handlers(node: object) -> list[dict]:
    """adapt 后的 JSON 里所有 ``"handler": "reverse_proxy"`` 的对象，不管嵌在第几层 subroute 里。"""
    if isinstance(node, dict):
        found = [node] if node.get("handler") == "reverse_proxy" else []
        return found + [h for value in node.values() for h in reverse_proxy_handlers(value)]
    if isinstance(node, list):
        return [h for value in node for h in reverse_proxy_handlers(value)]
    return []


def proxy_problems(config: dict, minimum: int) -> list[str]:
    """返回不合格的地方；空列表表示每个 reverse_proxy 都明确不用代理。

    Caddy 的上游传输层默认用 ``http.ProxyFromEnvironment``，只有写了 ``network_proxy`` 才换掉；
    ``none`` 这个模块不返回任何代理。所以判断条件是 ``transport.network_proxy.from == "none"``。
    """
    handlers = reverse_proxy_handlers(config)
    problems = []
    if len(handlers) < minimum:
        problems.append(f"found {len(handlers)} reverse_proxy handlers, expected at least {minimum}")
    for handler in handlers:
        transport = handler.get("transport")
        proxy = transport.get("network_proxy") if isinstance(transport, dict) else None
        if not isinstance(proxy, dict) or proxy.get("from") != "none":
            upstreams = [u.get("dial") for u in handler.get("upstreams", []) if isinstance(u, dict)]
            problems.append(f"reverse_proxy to {upstreams} lacks transport.network_proxy.from == \"none\"")
    return problems


def adapt(caddyfile: Path, image: str, env: dict[str, str]) -> dict:
    """在指定镜像里运行 ``caddy adapt``，返回 Caddy 实际会加载的 JSON 配置。"""
    variables = [part for name, value in env.items() for part in ("-e", f"{name}={value}")]
    out = subprocess.run(
        ["docker", "run", "--rm", *variables, "-v", f"{caddyfile.as_posix()}:/etc/caddy/Caddyfile:ro",
         image, "caddy", "adapt", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"],
        check=True, capture_output=True,
    ).stdout
    return json.loads(out)


def proxy_guard() -> list[str]:
    """对 GUARDED 里的每份 Caddyfile 运行守卫，返回 “文件: 问题” 列表，并打印每份的结果。"""
    failures = []
    for caddyfile, (image, env, minimum) in GUARDED.items():
        config = adapt(caddyfile, image, env)
        problems = proxy_problems(config, minimum)
        total = len(reverse_proxy_handlers(config))
        print(f"proxy guard {caddyfile.name} ({image}): {total} reverse_proxy handlers, {len(problems)} problems")
        failures += [f"{caddyfile.name}: {problem}" for problem in problems]
    return failures

# QA 列出的 admin/敏感目标（相对 /auth/v1/）。
TARGETS = [
    "admin/users",
    "admin/users/00000000-0000-0000-0000-000000000000",
    "admin/users/00000000-0000-0000-0000-000000000000/factors",
    "admin/audit",
    "admin/generate_link",
    "admin/sso/providers",
    "invite",
    "otp",
    "factors",
    "sso",
]

# “上一级”的各种写法。
DOTDOT = [
    "..%2f", "..%2F", "%2e%2e%2f", "%2E%2E%2F", "%2e%2e/", "%2E%2E/", ".%2e/", "%2e./",
    "..%5c", "..%5C", "..\\", "%2e%2e%5c",
    "..%252f", "%252e%252e%252f", "%252e%252e/",
    "..;/", "../",
]


def bypass_paths() -> list[str]:
    paths: list[str] = []
    for target in TARGETS:
        depth = target.count("/") + 1
        for up in DOTDOT:
            # 末尾落到允许路径，网关规范化后会以为是 /auth/v1/token。
            paths.append(f"/auth/v1/{target}/" + up * depth + "token")
            paths.append(f"/auth/v1/{target}/" + up * depth + "token?grant_type=password")
        # 允许路径在前、再跳回 admin 的写法。
        paths.append(f"/auth/v1/token/..%2f{target}")
        paths.append(f"/auth/v1/token;/../{target}")
        paths.append(f"/auth/v1/token/..;/{target}")
        paths.append(f"/auth/v1/./{target}")
        paths.append(f"/auth/v1/{target}/./")
        paths.append(f"/auth/v1/{target}")
    # 允许前缀中的编码斜杠和其他混淆。
    # 架构师列出的必测项。
    paths += [
        "/auth/v1/admin/users/..%2f..%2ftoken",  # QA 原始复现
        "/auth/v1/token%2fx", "/auth/v1/token%2Fx", "/auth/v1/admin%2fusers", "/auth/v1/admin%2Fusers",
        "/auth/v1/token%252f", "/auth/v1/%252e%252e/admin/users", "/auth/v1/token/%252e%252e/admin/users",
        "/auth/v1/token\\..\\admin\\users", "/auth/v1/token%5c..%5cadmin%5cusers", "/auth/v1/token%5C..%5Cadmin%5Cusers",
        "/auth/v1/admin/../token", "/auth/v1/./token", "/auth/v1/%2e/token", "/auth/v1/%2E%2E/auth/v1/token",
        "/auth/v1/token;x=1", "/auth/v1/token;/../admin/users",
        "//auth/v1/token", "/auth/v1//token", "/auth/v1/token/",
        "/AUTH/v1/token", "/auth/v1/Token", "/Auth/V1/token",
        "/auth/v1/token%00", "/auth/v1/token%00/../admin/users",
        "http://127.0.0.1/auth/v1/admin/users", "http://127.0.0.1/auth/v1/token",
    ]
    paths += REMOVED
    paths += [
        "/auth/v1/token%2f..%2fadmin%2fusers",
        "/auth/v1/token%2F..%2Fadmin%2Fusers",
        "/auth/v1%2ftoken",
        "/auth%2fv1%2ftoken",
        "/auth/v1/%74oken",
        "/auth/v1/TOKEN",
        "/auth/v1/token/",
        "/auth/v1/token/.",
        "/auth/v1/token;x=1",
        "/auth/v1/token%00",
        "/auth/v1//token",
        "/auth/v1/./token",
        "/auth/v1/user/../token",
        "/auth/v1/admin/../token",
    ]
    # EA-SEC-06 新放行的两个路径：同样只认逐字相等，不能当跳板。
    for name in ("verify", "resend"):
        paths += [
            f"/auth/v1/{name}/", f"/auth/v1/{name}/.", f"/auth/v1/{name}/x", f"/auth/v1/{name};x=1",
            f"/auth/v1/{name}%00", f"/auth/v1/{name}%2f", f"/auth/v1/{name}%3ftype=signup", f"/auth/v1/{name}x",
            f"/auth/v1/{name.upper()}", f"/auth/v1//{name}", f"/auth/v1/./{name}", f"/auth/v1%2f{name}",
            f"/auth/v1/%{ord(name[0]):02x}{name[1:]}", f"/verify/../auth/v1/{name}",
            f"/auth/v1/admin/../{name}", f"/auth/v1/admin/users/..%2f..%2f{name}",
            f"/auth/v1/{name}/../admin/users", f"/auth/v1/{name}/..%2fadmin%2fusers",
            f"/auth/v1/{name}%2f..%2fadmin%2fgenerate_link", f"/auth/v1/{name}\\..\\admin\\users",
        ]
    return paths


# 允许路径的正向对照：方法、路径和查询串都必须原样到达 Supabase。
ALLOWED_REQUESTS = [(m, p) for p, ms in sorted(ALLOWED_METHODS.items()) for m in sorted(ms)] + [
    ("POST", "/auth/v1/token?grant_type=password"),
    ("POST", "/auth/v1/token?grant_type=refresh_token"),
    ("POST", "/auth/v1/logout?scope=local"),
    ("POST", "/auth/v1/signup?redirect_to=https%3A%2F%2F192.168.1.20%3A8443%2Fauth%2Fcallback"),
    ("POST", "/auth/v1/recover?redirect_to=https%3A%2F%2F192.168.1.20%3A8443%2Freset-password"),
    ("GET", "/auth/v1/user?x=%2F%252f"),
    ("POST", "/auth/v1/verify?redirect_to=https%3A%2F%2F192.168.1.20%3A8443%2F"),
    ("POST", "/auth/v1/resend?redirect_to=https%3A%2F%2F192.168.1.20%3A8443%2F"),
]

# 允许路径上前端不用的方法必须被拒绝（网关 404）。
METHOD_REJECTS = [
    ("GET", "/auth/v1/token"), ("PUT", "/auth/v1/token"), ("DELETE", "/auth/v1/token"), ("OPTIONS", "/auth/v1/token"),
    ("GET", "/auth/v1/signup"), ("GET", "/auth/v1/recover"), ("GET", "/auth/v1/logout"),
    ("POST", "/auth/v1/user"), ("DELETE", "/auth/v1/user"), ("PATCH", "/auth/v1/user"),
    # GET /verify 是邮件链接的入口（会把登录凭证放进跳转地址），经网关一律不可用（EA-SEC-06）。
    ("GET", "/auth/v1/verify"), ("HEAD", "/auth/v1/verify"), ("PUT", "/auth/v1/verify"), ("post", "/auth/v1/verify"),
    ("GET", "/auth/v1/verify?token=abc&type=signup&redirect_to=https%3A%2F%2Fx"),
    ("GET", "/auth/v1/verify?token=pkce_abc&type=recovery"),
    ("GET", "/auth/v1/resend"), ("PUT", "/auth/v1/resend"), ("DELETE", "/auth/v1/resend"),
    ("post", "/auth/v1/token"), ("Post", "/auth/v1/token"), ("get", "/auth/v1/user"),
]

# QA 追加类别：三重编码、控制字符。
EXTRA_PATHS = [
    "/auth/v1/admin/users/..%25252f..%25252ftoken", "/auth/v1/%2525252e%2525252e/admin/users",
    "/auth/v1/token%0d%0aX:1", "/auth/v1/token%09", "/auth/v1/token%20", "/auth/v1/token%0a",
    "/auth/v1/admin/users%00/../../token", "/auth/v1/token%7f",
]

# 从清单中移除的路径（前端不经网关调用）必须被拒绝。
REMOVED = [
    "/auth/v1/settings", "/auth/v1/health",
]


def raw_request(port: int, use_tls: bool, path: str, method: str = "GET",
                version: str = "HTTP/1.1", extra_headers: str = "", raw_line: str | None = None) -> dict[str, str]:
    """发送原始请求，返回状态码、响应头（小写键）和响应体长度。路径原样发送，不做任何编码或清理。
    raw_line 给出时整行请求行原样发送（用于请求行变体）。"""
    sock = socket.create_connection(("127.0.0.1", port), timeout=10)
    if use_tls:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE  # 测试证书是 Caddy 本地 CA；这里只测路由
        sock = ctx.wrap_socket(sock)
    host = f"127.0.0.1:{port}"
    line = raw_line if raw_line is not None else f"{method} {path} {version}"
    body = "{}" if method.upper() in ("POST", "PUT", "PATCH") else ""
    req = (f"{line}\r\nHost: {host}\r\nConnection: close\r\napikey: test\r\n{extra_headers}"
           f"Content-Length: {len(body)}\r\n\r\n{body}")
    sock.sendall(req.encode("latin-1"))
    data = b""
    while True:
        try:
            chunk = sock.recv(65536)
        except (ConnectionResetError, ssl.SSLError):
            break
        if not chunk:
            break
        data += chunk
    sock.close()
    head, _, payload = data.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    parts = lines[0].split(" ")
    result = {"status": parts[1] if len(parts) > 1 else "?", "body-length": str(len(payload))}
    for line in lines[1:]:
        if ":" in line:
            k, v = line.split(":", 1)
            result[k.strip().lower()] = v.strip()
    return result


def compose(project: str, workdir: Path, *args: str) -> str:
    return subprocess.run(
        ["docker", "compose", "-p", project, "-f", str(workdir / "compose.yaml"), *args],
        check=True, capture_output=True, text=True,
    ).stdout


def main() -> int:
    project = "ea04-gwtest-" + secrets.token_hex(3)
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        (work / "Caddyfile.stub").write_text(STUB_CADDYFILE, encoding="utf-8")
        (work / "compose.yaml").write_text(
            COMPOSE.format(
                image=CADDY_IMAGE,
                stub=(work / "Caddyfile.stub").as_posix(),
                caddyfile=CADDYFILE.as_posix(),
                prod_image=PROD_CADDY_IMAGE,
                prod_caddyfile=PROD_CADDYFILE.as_posix(),
            ),
            encoding="utf-8",
        )
        guard_failures = proxy_guard()
        for failure in guard_failures:
            print(f"  proxy guard: {failure}")
        try:
            compose(project, work, "up", "-d")
            PROJECT["network"] = f"{project}_default"
            https_port = int(compose(project, work, "port", "gateway", "8443").strip().rsplit(":", 1)[1])
            http_port = int(compose(project, work, "port", "gateway", "8080").strip().rsplit(":", 1)[1])
            # 等网关签发证书、监听就绪。
            for _ in range(60):
                try:
                    if raw_request(https_port, True, "/auth/v1/user", "GET").get("x-stub") == "supabase":
                        break
                except OSError:
                    pass
                time.sleep(1)
            allow_list = run_cases(https_port, http_port)
            proxy = run_proxy_cases(project, work)
            hosts = run_host_cases()
            return 1 if allow_list or proxy or hosts or guard_failures else 0
        finally:
            subprocess.run(
                ["docker", "compose", "-p", project, "-f", str(work / "compose.yaml"), "down", "-v"],
                capture_output=True,
            )


def run_host_cases() -> int:
    """自己的主机名照常转发，别的主机名回 421。返回失败数。

    用容器里的 curl 直连网关：TLS 按自己的主机名握手，只换 Host（HTTP/2 是 :authority），
    才能走到 Caddy 的路由。``localhost`` 让 Caddy 用自己的本地 CA 签证书，不需要真的域名。
    """
    entries = [("prod-https", "localhost", "443"), ("gateway", "127.0.0.1", "8443")]
    failures, count = [], 0
    for service, name, port in entries:
        for version in ("1.1", "2"):
            for host, path, status, stub in (
                (None, "/api/v1/health", "200", "api"),
                (None, "/login", "200", "web"),
                ("other.test", "/api/v1/health", "421", ""),
                ("other.test", "/login", "421", ""),
            ):
                count += 1
                command = ["docker", "run", "--rm", "--network", PROJECT["network"], CURL_IMAGE, "-sk",
                           f"--http{version}", "--retry", "10", "--retry-connrefused", "-o", "/dev/null",
                           "--connect-to", f"{name}:{port}:{service}:{port}",
                           "-w", "%{http_version} %{http_code} %header{x-stub}", f"https://{name}:{port}{path}"]
                if host:
                    command += ["-H", f"Host: {host}"]
                got = subprocess.run(command, capture_output=True, text=True, check=False).stdout.strip()
                expected = f"{version} {status} {stub}".strip()
                if got != expected:
                    failures.append(f"{service} HTTP/{version} host={host or name} {path}: got {got!r}, expected {expected!r}")
    print(f"host cases: {count} requests, {len(failures)} failures")
    for failure in failures:
        print(f"  {failure}")
    return len(failures)


def decoy_requests(project: str, work: Path) -> list[str]:
    """诱饵代理访问日志里的请求，每个一行“方法 地址”。"""
    time.sleep(1)  # 日志由 Docker 异步收集
    found = []
    for line in compose(project, work, "logs", "--no-log-prefix", "decoy").splitlines():
        if '"http.log.access' in line:
            request = json.loads(line)["request"]
            found.append(f"{request['method']} {request['uri']}")
    return found


def run_proxy_cases(project: str, work: Path) -> int:
    """带代理变量的两个网关：请求由真正的上游回答，诱饵收到 0 个请求。返回失败数。"""
    def port(service: str, internal: str) -> int:
        return int(compose(project, work, "port", service, internal).strip().rsplit(":", 1)[1])

    prod, lan_https, lan_http = port("prod-proxied", "80"), port("lan-proxied", "8443"), port("lan-proxied", "8080")
    for _ in range(60):  # 等两个网关监听就绪（局域网那个要先签本地证书）
        try:
            raw_request(prod, False, "/login")
            raw_request(lan_https, True, "/login")
            break
        except OSError:
            time.sleep(1)
    failures = []
    for service in ("prod-proxied", "lan-proxied"):
        names = compose(project, work, "exec", "-T", service, "env")
        if ("HTTP_PROXY=http://decoy:8888" not in names or "http_proxy=http://decoy:8888" not in names
                or "NO_PROXY" in names.upper()):
            failures.append(f"{service}: proxy variables are not set as the test requires")
    cases = [("prod-proxied http-80", prod, False, "GET", "/api/v1/health", "api"),
             ("prod-proxied http-80", prod, False, "GET", "/login", "web")]
    for name, entry_port, tls in (("lan-proxied https-8443", lan_https, True), ("lan-proxied http-8080", lan_http, False)):
        cases += [(name, entry_port, tls, "GET", "/api/v1/health", "api"),
                  (name, entry_port, tls, "GET", "/login", "web"),
                  (name, entry_port, tls, "POST", "/auth/v1/token?grant_type=password", "supabase")]
    for name, entry_port, tls, method, path, stub in cases:
        try:
            r = raw_request(entry_port, tls, path, method)
        except OSError as exc:
            r = {"status": f"conn-error {exc}"}
        if r.get("status") != "200" or r.get("x-stub") != stub or r.get("x-received-uri") != path:
            failures.append(f"{name}: {method} {path} was not answered by the {stub} upstream: "
                            f"status={r.get('status')} x-stub={r.get('x-stub')} x-decoy={r.get('x-decoy')}")
    seen = decoy_requests(project, work)
    if seen:
        failures.append(f"decoy proxy received {len(seen)} requests: {seen}")
    # 对照：同一个容器、同样的变量，busybox wget 会读 http_proxy，请求应当到诱饵。
    controls = {"prod-proxied": "http://api:8000/decoy-self-check",
                "lan-proxied": "http://supabase-stub:9999/decoy-self-check"}
    for service, url in controls.items():
        subprocess.run(["docker", "compose", "-p", project, "-f", str(work / "compose.yaml"),
                        "exec", "-T", service, "wget", "-q", "-O", "/dev/null", url],
                       capture_output=True, check=False)  # 诱饵回 502，wget 以非零退出，这是预期
    after = decoy_requests(project, work)
    if after[len(seen):] != [f"GET {url}" for url in controls.values()]:
        failures.append(f"decoy self-check failed, decoy log: {after}")
    print(f"proxy cases: {len(cases)} requests through 2 gateways with HTTP_PROXY/http_proxy set, "
          f"decoy received {len(seen)}, self-check {len(after) - len(seen)}/2, {len(failures)} failures")
    for failure in failures:
        print(f"  {failure}")
    return len(failures)


def check_rejected(entry: str, path: str, r: dict[str, str], method: str = "") -> list[dict[str, str]]:
    """被拒请求：Supabase 不得收到任何东西；原始路径以 /auth/v1 开头（不分大小写）时必须由网关自己返回 404。"""
    out = []
    if r.get("x-stub") == "supabase":
        out.append({"entry": entry, "path": f"{method} {path}".strip(), "why": "Supabase received a rejected request", **r})
    elif path.lower().startswith("/auth/v1") and (
        r.get("status") != "404" or r.get("x-stub") or r.get("body-length", "0") != "0"
    ):
        # 网关自己的 404 响应体为空；旧配置下被转发的请求也可能返回 404，但带非空响应体。
        out.append({"entry": entry, "path": f"{method} {path}".strip(), "why": "expected gateway 404 with empty body, no upstream", **r})
    return out


PROJECT: dict[str, str] = {}


def curl_h2(requests: list[tuple[str, str]]) -> list[tuple[str, str, dict[str, str]]]:
    """在 Compose 网络内用 curl 发 HTTP/2 请求（--path-as-is，不规范化）。URL 主机用 127.0.0.1（不发 SNI），
    --connect-to 指向网关容器。返回 (方法, 路径, 结果)。"""
    script = (
        'while IFS=" " read -r m p; do '
        'r=$(curl -sk --http2 --path-as-is -X "$m" -d "{}" -o /tmp/b --connect-to 127.0.0.1:8443:gateway:8443 '
        '-w "%{http_version}\\t%{http_code}\\t%{size_download}\\t%header{x-stub}\\t%header{x-received-uri}\\t%header{x-received-method}" '
        '"https://127.0.0.1:8443$p"); '
        'printf "%s\\t%s\\t%s\\n" "$r" "$m" "$p"; done'
    )
    # 绝对形式的请求目标 curl 无法原样发出，HTTP/2 下跳过；GET 也带 -d 会变成有体请求，这里只关心路由。
    send = [(m, p) for m, p in requests if p.startswith("/")]
    proc = subprocess.run(
        ["docker", "run", "--rm", "-i", "--network", PROJECT["network"], "--entrypoint", "sh", CURL_IMAGE, "-c", script],
        # 用字节传输：Windows 的文本模式管道会把 \n 变成 \r\n，curl 会把 \r 当成路径的一部分。
        input=("".join(f"{m} {p}\n" for m, p in send)).encode("utf-8"), capture_output=True, check=True,
    )
    results = []
    for line in proc.stdout.decode("utf-8", "replace").splitlines():
        version, code, size, stub, received, rmethod, method, path = line.split("\t", 7)
        results.append((method, path, {"version": version, "status": code, "body-length": size, "x-stub": stub,
                                       "x-received-uri": received, "x-received-method": rmethod}))
    if len(results) != len(send):
        raise RuntimeError(f"h2 results {len(results)} != requests {len(send)}: {proc.stderr[:500]!r}")
    return results


def rejected_requests() -> list[tuple[str, str]]:
    """所有应被拒绝的 (方法, 路径)：绕过写法用 POST 和 GET 各发一次（token 允许 POST），再加方法拒绝和追加类别。"""
    out = [(m, p) for p in bypass_paths() + EXTRA_PATHS for m in ("POST", "GET")]
    return out + METHOD_REJECTS


# 请求行和请求头变体（只走 HTTP/1.1 原始 socket）：(说明, raw_line, 额外头, 期望网关 404)。
REQUEST_VARIANTS = [
    ("absolute-form to admin", "POST http://127.0.0.1/auth/v1/admin/users HTTP/1.1", "", True),
    ("absolute-form other host", "POST https://evil.example/auth/v1/token/..%2f..%2fadmin/users HTTP/1.1", "", True),
    ("HTTP/1.0", "POST /auth/v1/admin/users/..%2f..%2ftoken HTTP/1.0", "", True),
    ("double space", "POST  /auth/v1/admin/users/..%2f..%2ftoken HTTP/1.1", "", False),
    ("tab separator", "POST\t/auth/v1/admin/users HTTP/1.1", "", False),
    ("asterisk-form", "OPTIONS * HTTP/1.1", "", False),
    ("X-Original-URL", "POST /auth/v1/token HTTP/1.1", "X-Original-URL: /auth/v1/admin/users\r\nX-Rewrite-URL: /auth/v1/admin/users\r\n", None),
    ("X-Forwarded-Prefix", "POST /auth/v1/token HTTP/1.1", "X-Forwarded-Prefix: /auth/v1/admin\r\nX-Forwarded-Path: /auth/v1/admin/users\r\n", None),
    ("method override", "POST /auth/v1/token HTTP/1.1", "X-HTTP-Method-Override: DELETE\r\nX-Method-Override: DELETE\r\n", None),
]


def run_cases(https_port: int, http_port: int) -> int:
    failures: list[dict[str, str]] = []
    checked = 0
    entries = [("https-8443", https_port, True), ("http-8080-tunnel", http_port, False)]

    def allowed_ok(r: dict[str, str], method: str, path: str) -> bool:
        return (r.get("x-stub") == "supabase" and r.get("x-received-uri") == path
                and r.get("x-received-method") == method)

    # 正向对照：允许的方法 + 路径必须逐字到达 Supabase，查询串保留。
    for name, port, tls in entries:
        for method, path in ALLOWED_REQUESTS:
            checked += 1
            r = raw_request(port, tls, path, method)
            if not allowed_ok(r, method, path):
                failures.append({"entry": name, "path": f"{method} {path}", "why": "allowed request not forwarded verbatim", **r})
    # 范围对照：只限制 /auth/v1；前端页面（含 /auth/callback）和 /api/v1 照常转发。
    for name, port, tls in entries:
        for path, stub in (("/auth/callback", "web"), ("/reset-password", "web"), ("/login", "web"),
                           ("/api/v1/health", "api"), ("/api/v1/x?redirect=%2F", "api")):
            checked += 1
            r = raw_request(port, tls, path)
            if r.get("x-stub") != stub or r.get("x-received-uri") != path:
                failures.append({"entry": name, "path": path, "why": f"expected verbatim to {stub}", **r})
    # 绕过尝试与方法限制：Supabase 不得收到；/auth/v1 下由网关返回空体 404。
    for name, port, tls in entries:
        for method, path in rejected_requests():
            checked += 1
            try:
                r = raw_request(port, tls, path, method)
            except OSError as exc:
                r = {"status": f"conn-error {exc}"}
            failures += check_rejected(name, path, r, method)
    # 请求行、请求头变体：Supabase 收到的只能是允许路径（头部不改变路由）。
    for name, port, tls in entries:
        for label, line, headers, expect_404 in REQUEST_VARIANTS:
            checked += 1
            try:
                r = raw_request(port, tls, "", raw_line=line, extra_headers=headers)
            except OSError as exc:
                r = {"status": f"conn-error {exc}"}
            got = r.get("x-received-uri", "")
            if r.get("x-stub") == "supabase" and (got.split("?", 1)[0] not in ALLOWED or r.get("x-received-method") != "POST"):
                failures.append({"entry": name, "path": label, "why": "Supabase received non-allowed request (variant)", **r})
            elif expect_404 and r.get("x-stub") == "supabase":
                failures.append({"entry": name, "path": label, "why": "variant should be rejected", **r})
    # HTTP/2（仅 HTTPS 入口）：用容器里的 curl，在 Compose 网络内直连网关。
    rejected = rejected_requests()
    for method, path, r in curl_h2(list(ALLOWED_REQUESTS) + rejected):
        checked += 1
        if (method, path) in ALLOWED_REQUESTS:
            if r.get("version") != "2" or not allowed_ok(r, method, path):
                failures.append({"entry": "https-8443-h2", "path": f"{method} {path}", "why": "allowed request not forwarded verbatim over h2", **r})
        else:
            failures += check_rejected("https-8443-h2", path, r, method)
    print(f"checked {checked} requests, {len(failures)} failures")
    summary: dict[str, int] = {}
    for f in failures:
        key = f"{f['entry']}: {f['why']}"
        summary[key] = summary.get(key, 0) + 1
    for key, count in sorted(summary.items()):
        print(f"  {count:4d}  {key}")
    for f in failures[:60]:
        print(json.dumps({k: f.get(k) for k in ("entry", "path", "why", "status", "body-length", "x-stub", "x-received-uri", "x-received-method")}, ensure_ascii=False))
    if len(failures) > 60:
        print(f"... {len(failures) - 60} more")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

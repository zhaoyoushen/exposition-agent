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

    python scripts/test-lan-gateway.py          # 失败时退出码 1

副作用：启动一个随机名称的 Compose 项目（只绑定 127.0.0.1 随机端口），结束时删除。
"""

from __future__ import annotations

import json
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
CADDY_IMAGE = "caddy:2.11.9"  # 与 deploy/compose.lan.yaml 一致；升级 Caddy 时重新运行本测试
CURL_IMAGE = "curlimages/curl:8.17.0"

# 与 deploy/Caddyfile.lan 的允许清单一致；Supabase 只允许逐字收到这些路径。
ALLOWED = {
    f"/auth/v1/{name}"
    for name in ("token", "signup", "user", "logout", "recover")
}

# 桩：每个上游都把收到的原始 URI 回显在响应头里，并标明自己是谁。
STUB_CADDYFILE = """{
	auto_https off
}
:9999 {
	header X-Stub supabase
	header X-Received-Uri "{http.request.orig_uri}"
	respond "stub" 200
}
:8000 {
	header X-Stub api
	header X-Received-Uri "{http.request.orig_uri}"
	respond "stub" 200
}
:3000 {
	header X-Stub web
	header X-Received-Uri "{http.request.orig_uri}"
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
"""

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
    return paths


# 允许路径的正向对照：路径和查询串都必须原样到达 Supabase。
ALLOWED_REQUESTS = sorted(ALLOWED) + [
    "/auth/v1/token?grant_type=password",
    "/auth/v1/token?grant_type=refresh_token",
    "/auth/v1/logout?scope=local",
    "/auth/v1/signup?redirect_to=https%3A%2F%2F192.168.1.20%3A8443%2Fauth%2Fcallback",
    "/auth/v1/recover?redirect_to=https%3A%2F%2F192.168.1.20%3A8443%2Freset-password",
    "/auth/v1/user?x=%2F%252f",
]

# 从清单中移除的路径（前端不经网关调用）必须被拒绝。
REMOVED = [
    "/auth/v1/verify", "/auth/v1/verify?token=abc&type=signup&redirect_to=https%3A%2F%2Fx",
    "/auth/v1/resend", "/auth/v1/settings", "/auth/v1/health",
]


def raw_request(port: int, use_tls: bool, path: str) -> dict[str, str]:
    """发送原始请求行，返回状态码和响应头（小写键）。路径原样发送，不做任何编码或清理。"""
    sock = socket.create_connection(("127.0.0.1", port), timeout=10)
    if use_tls:
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE  # 测试证书是 Caddy 本地 CA；这里只测路由
        sock = ctx.wrap_socket(sock)
    host = f"127.0.0.1:{port}"
    req = f"GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\napikey: test\r\n\r\n"
    sock.sendall(req.encode("latin-1"))
    data = b""
    while True:
        chunk = sock.recv(65536)
        if not chunk:
            break
        data += chunk
    sock.close()
    head = data.split(b"\r\n\r\n", 1)[0].decode("latin-1")
    lines = head.split("\r\n")
    result = {"status": lines[0].split(" ")[1] if len(lines[0].split(" ")) > 1 else "?"}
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
            ),
            encoding="utf-8",
        )
        try:
            compose(project, work, "up", "-d")
            PROJECT["network"] = f"{project}_default"
            https_port = int(compose(project, work, "port", "gateway", "8443").strip().rsplit(":", 1)[1])
            http_port = int(compose(project, work, "port", "gateway", "8080").strip().rsplit(":", 1)[1])
            # 等网关签发证书、监听就绪。
            for _ in range(60):
                try:
                    if raw_request(https_port, True, "/auth/v1/user").get("x-stub") == "supabase":
                        break
                except OSError:
                    pass
                time.sleep(1)
            return run_cases(https_port, http_port)
        finally:
            subprocess.run(
                ["docker", "compose", "-p", project, "-f", str(work / "compose.yaml"), "down", "-v"],
                capture_output=True,
            )


def check_rejected(entry: str, path: str, r: dict[str, str]) -> list[dict[str, str]]:
    """被拒请求：Supabase 不得收到任何东西；原始路径以 /auth/v1 开头（不分大小写）时必须由网关自己返回 404。"""
    out = []
    if r.get("x-stub") == "supabase":
        out.append({"entry": entry, "path": path, "why": "Supabase received a rejected request", **r})
    elif path.lower().startswith("/auth/v1") and (r.get("status") != "404" or r.get("x-stub")):
        out.append({"entry": entry, "path": path, "why": "expected gateway 404 without upstream", **r})
    return out


PROJECT: dict[str, str] = {}


def curl_h2(paths: list[str]) -> list[tuple[str, dict[str, str]]]:
    """在 Compose 网络内用 curl 发 HTTP/2 请求（--path-as-is，不规范化）。URL 主机用 127.0.0.1（不发 SNI），
    --connect-to 指向网关容器。返回 (路径, 结果)。"""
    script = (
        'while IFS= read -r p; do '
        'r=$(curl -sk --http2 --path-as-is -o /dev/null --connect-to 127.0.0.1:8443:gateway:8443 '
        '-w "%{http_version}\\t%{http_code}\\t%header{x-stub}\\t%header{x-received-uri}" "https://127.0.0.1:8443$p"); '
        'printf "%s\\t%s\\n" "$r" "$p"; done'
    )
    # 绝对形式的请求目标 curl 无法原样发出，HTTP/2 下跳过。
    send = [p for p in paths if p.startswith("/")]
    proc = subprocess.run(
        ["docker", "run", "--rm", "-i", "--network", PROJECT["network"], "--entrypoint", "sh", CURL_IMAGE, "-c", script],
        # 用字节传输：Windows 的文本模式管道会把 \n 变成 \r\n，curl 会把 \r 当成路径的一部分。
        input=("\n".join(send) + "\n").encode("utf-8"), capture_output=True, check=True,
    )
    stdout = proc.stdout.decode("utf-8", "replace")
    results = []
    for line in stdout.splitlines():
        version, code, stub, received, path = line.split("\t", 4)
        results.append((path, {"version": version, "status": code, "x-stub": stub, "x-received-uri": received}))
    if len(results) != len(send):
        raise RuntimeError(f"h2 results {len(results)} != requests {len(send)}: {proc.stderr[:500]!r}")
    return results


def run_cases(https_port: int, http_port: int) -> int:
    failures: list[dict[str, str]] = []
    checked = 0
    entries = [("https-8443", https_port, True), ("http-8080-tunnel", http_port, False)]
    # 正向对照：允许路径必须逐字到达 Supabase，查询串保留。
    for name, port, tls in entries:
        for path in ALLOWED_REQUESTS:
            checked += 1
            r = raw_request(port, tls, path)
            if r.get("x-stub") != "supabase" or r.get("x-received-uri") != path:
                failures.append({"entry": name, "path": path, "why": "allowed path not forwarded verbatim", **r})
    # 范围对照：只限制 /auth/v1；前端页面（含 /auth/callback）和 /api/v1 照常转发。
    for name, port, tls in entries:
        for path, stub in (("/auth/callback", "web"), ("/reset-password", "web"), ("/login", "web"),
                           ("/api/v1/health", "api"), ("/api/v1/x?redirect=%2F", "api")):
            checked += 1
            r = raw_request(port, tls, path)
            if r.get("x-stub") != stub or r.get("x-received-uri") != path:
                failures.append({"entry": name, "path": path, "why": f"expected verbatim to {stub}", **r})
    # 绕过尝试：Supabase 不得收到允许清单以外的原始路径。
    for name, port, tls in entries:
        for path in bypass_paths():
            checked += 1
            try:
                r = raw_request(port, tls, path)
            except OSError as exc:
                r = {"status": f"conn-error {exc}"}
            failures += check_rejected(name, path, r)
    # HTTP/2（仅 HTTPS 入口）：用容器里的 curl，在 Compose 网络内直连网关。
    h2_paths = list(ALLOWED_REQUESTS) + bypass_paths()
    for path, r in curl_h2(h2_paths):
        checked += 1
        if path in ALLOWED_REQUESTS:
            if r.get("version") != "2" or r.get("x-stub") != "supabase" or r.get("x-received-uri") != path:
                failures.append({"entry": "https-8443-h2", "path": path, "why": "allowed path not forwarded verbatim over h2", **r})
        else:
            failures += check_rejected("https-8443-h2", path, r)
    print(f"checked {checked} requests, {len(failures)} failures")
    summary: dict[str, int] = {}
    for f in failures:
        key = f"{f['entry']}: {f['why']}"
        summary[key] = summary.get(key, 0) + 1
    for key, count in sorted(summary.items()):
        print(f"  {count:4d}  {key}")
    for f in failures[:60]:
        print(json.dumps({k: f.get(k) for k in ("entry", "path", "why", "status", "x-stub", "x-received-uri")}, ensure_ascii=False))
    if len(failures) > 60:
        print(f"... {len(failures) - 60} more")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())

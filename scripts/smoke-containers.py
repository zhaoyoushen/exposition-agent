"""无生产凭证的 Linux 镜像冒烟；只创建并删除本次随机项目的临时容器。

先构建 exhibition-leads-api:local 和 exhibition-leads-web:local。
不验证公网 HTTPS/真实 Supabase/模型；需要运行中的 Docker Desktop 或 Engine。

除了原有的网关、登录页、就绪和音频解码检查，还有两组（都用真实的 deploy/Caddyfile）：

- 代理变量（EA-CLOUD-04）：api 和 gateway 容器里设了 HTTP_PROXY/http_proxy，指向只记录的诱饵代理。
  网关转发和 API 健康检查都不能走它：诱饵必须收到 0 个请求。最后在这两个容器里各用一个
  会读代理变量的客户端发一次请求作对照，证明变量确实在、诱饵确实记得下来。
- 网关超时（EA-CLOUD-02）三格：慢速上传在 150 秒被切断；正常速度的 10 MB 上传完整通过；
  被限流的上传收到的是 429，不是网络错误。

三格都发到转写接口并且先把这个账号的次数用完：冒烟栈没有数据库，没用完次数时 API 不读请求体就回 503，
只有被限流这条路会把请求体读完再回答。所以“通过”指请求体完整到达 API、API 的回答原样回到客户端，
不是转写成功。只测了 HTTP/1.1 明文入口；HTTPS、HTTP/2、HTTP/3 没有测。全程约 3 分半钟。
"""

import http.client
import json
import select
import socket
import subprocess
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from uuid import uuid4

import httpx

ROOT = Path(__file__).resolve().parents[1]

DECOY = "http://decoy:8888"
# 转写接口的次数：同一账号 60 秒内 20 次（backend/src/app/presentation/rate_limit.py）。
TRANSCRIPTION_LIMIT = 20
MAX_AUDIO_BYTES = 10 * 1024 * 1024
UPLOAD_PATH = f"/api/v1/conversations/{uuid4()}/transient-transcription"
# 登录替身（compose.smoke.yaml 的 auth-stub）不核对令牌，这里的值只是占位。
FAKE_TOKEN = "smoke-fictional-token"
# deploy/Caddyfile 的 read_body。
READ_BODY_SECONDS = 150


@dataclass
class Upload:
    """一次按固定速度发送的上传的结果。``status`` 为 None 表示没有读到回应。"""

    sent: int = 0
    seconds: float = 0.0
    answered_early: bool = False  # 请求体还没发完，对端就回答或断开了
    status: int | None = None
    headers: dict[str, str] = field(default_factory=dict)
    body: bytes = b""
    error: str = ""
    reuse_status: int | None = None  # 同一条连接上再发一个 GET 得到的状态


def paced_upload(
    port: int,
    size: int,
    chunk: int,
    pause: float,
    give_up_after: float,
    reuse: bool = False,
) -> Upload:
    """用原始 socket 按 ``chunk`` 字节 / ``pause`` 秒的速度上传 ``size`` 字节，模拟上行慢的手机。

    不用 httpx：要自己控制发送速度，还要看清对端是在第几个字节回答或断开的。
    ``reuse`` 为真时，读完回应后在同一条连接上再发一个 GET：连接还能用，说明网关没有因为这次上传断开它。
    """
    result = Upload()
    sock = socket.create_connection(("127.0.0.1", port), timeout=10)
    started = time.monotonic()
    try:
        sock.sendall(
            (
                f"POST {UPLOAD_PATH} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
                f"Authorization: Bearer {FAKE_TOKEN}\r\nContent-Type: audio/webm\r\n"
                f"Content-Length: {size}\r\n\r\n"
            ).encode()
        )
        block = b"\0" * chunk
        while result.sent < size and time.monotonic() - started < give_up_after:
            # select 既是限速用的等待，也能发现对端提前回答或断开。
            if select.select([sock], [], [], pause)[0]:
                result.answered_early = True
                break
            piece = block[: size - result.sent]
            sock.sendall(piece)
            result.sent += len(piece)
        sock.settimeout(30)
        response = http.client.HTTPResponse(sock, method="POST")
        response.begin()
        result.status = response.status
        result.headers = {name.lower(): value for name, value in response.getheaders()}
        result.body = response.read()
        if reuse:
            sock.sendall(
                f"GET /api/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n".encode()
            )
            again = http.client.HTTPResponse(sock, method="GET")
            again.begin()
            again.read()
            result.reuse_status = again.status
    except (OSError, http.client.HTTPException) as exc:
        result.error = repr(exc)
    finally:
        result.seconds = time.monotonic() - started
        sock.close()
    return result


def describe(upload: Upload) -> str:
    return (
        f"sent={upload.sent} seconds={upload.seconds:.1f} early={upload.answered_early} "
        f"status={upload.status} connection={upload.headers.get('connection')} "
        f"retry-after={upload.headers.get('retry-after')} reuse={upload.reuse_status} "
        f"error={upload.error or '-'}"
    )


def decoy_requests(command: list[str]) -> list[str]:
    """诱饵代理访问日志里的请求，每个一行“来源 方法 地址”。"""
    time.sleep(1)  # 日志由 Docker 异步收集
    logs = subprocess.check_output(
        [*command, "logs", "--no-log-prefix", "decoy"], text=True, encoding="utf-8"
    )
    found = []
    for line in logs.splitlines():
        if '"http.log.access' not in line:
            continue
        request = json.loads(line)["request"]
        found.append(f"{request['remote_ip']} {request['method']} {request['uri']}")
    return found


def check_proxy_variables_are_ignored(command: list[str]) -> None:
    """EA-CLOUD-04：变量在容器里，网关和 API 健康检查却没有请求到诱饵；再用对照证明诱饵抓得到。"""
    for service in ("api", "gateway"):
        names = subprocess.check_output(
            [*command, "exec", "-T", service, "env"], text=True
        )
        assert f"HTTP_PROXY={DECOY}" in names and f"http_proxy={DECOY}" in names, (
            service
        )
        assert "NO_PROXY" not in names.upper(), service
    seen = decoy_requests(command)
    assert seen == [], f"decoy proxy received requests: {seen}"
    # 对照一：网关容器里读代理变量的客户端（busybox wget）会到诱饵，得到诱饵的 502。
    subprocess.run(
        [
            *command,
            "exec",
            "-T",
            "gateway",
            "wget",
            "-q",
            "-O",
            "/dev/null",
            "http://api:8000/api/v1/health",
        ],
        capture_output=True,
        check=False,  # 诱饵回 502，客户端以非零退出，这是预期
    )
    # 对照二：改之前的健康检查写法（urlopen 读代理变量）在 API 容器里会到诱饵。
    old_health_check = "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/v1/health').close()"
    subprocess.run(
        [*command, "exec", "-T", "api", "python", "-c", old_health_check],
        capture_output=True,
        check=False,  # 诱饵回 502，客户端以非零退出，这是预期
    )
    seen = [entry.split(" ", 1)[1] for entry in decoy_requests(command)]
    assert seen == [
        "GET http://api:8000/api/v1/health",
        "GET http://127.0.0.1:8000/api/v1/health",
    ], f"decoy self-check failed: {seen}"
    print(
        "Proxy cell passed: gateway and API health check sent 0 requests to the decoy; self-check 2/2."
    )


def check_gateway_timeouts(port: int) -> None:
    """EA-CLOUD-02 的三格。先把转写次数用完，之后每个上传都由 API 读完请求体再回 429。"""
    with httpx.Client(
        base_url=f"http://127.0.0.1:{port}", timeout=10, trust_env=False
    ) as client:
        headers = {
            "Authorization": f"Bearer {FAKE_TOKEN}",
            "Content-Type": "audio/webm",
        }
        # 没有数据库：放行的请求在查会话归属时得到 503（不读请求体）。
        primed = [
            client.post(UPLOAD_PATH, headers=headers).status_code
            for _ in range(TRANSCRIPTION_LIMIT)
        ]
        assert primed == [503] * TRANSCRIPTION_LIMIT, primed
        assert client.post(UPLOAD_PATH, headers=headers).status_code == 429

    # 第 1 格放到线程里：它要等满 150 秒；是否限流在请求头到达时就定了，不受后面 60 秒窗口影响。
    slow: list[Upload] = []
    slow_thread = threading.Thread(
        target=lambda: slow.append(
            # 每秒 1 KiB：10 MiB 要近 3 小时，网关必须在 read_body 到点时切断。
            paced_upload(
                port,
                MAX_AUDIO_BYTES,
                chunk=1024,
                pause=1,
                give_up_after=READ_BODY_SECONDS + 40,
            )
        )
    )
    slow_thread.start()

    # 第 2 格：10 MiB、约 1 MiB/s（10 秒左右）。全部字节发完之后才收到 API 的回答（带 X-Request-ID）。
    normal = paced_upload(
        port, MAX_AUDIO_BYTES, chunk=65536, pause=0.0625, give_up_after=60
    )
    print(f"cell 2 normal-speed 10 MB upload: {describe(normal)}")
    assert (
        normal.sent == MAX_AUDIO_BYTES
        and not normal.answered_early
        and not normal.error
    ), normal
    assert normal.status == 429 and normal.headers.get("x-request-id"), normal

    # 第 3 格：被限流的上传，2 MiB、约 64 KiB/s（30 秒左右，上行慢的手机）。
    # 浏览器要看到 429、Retry-After 和错误码，而且连接没有被断开（同一条连接还能再发请求）。
    limited = paced_upload(
        port, 2 * 1024 * 1024, chunk=16384, pause=0.25, give_up_after=90, reuse=True
    )
    print(f"cell 3 rate-limited upload:       {describe(limited)}")
    assert (
        limited.sent == 2 * 1024 * 1024
        and not limited.answered_early
        and not limited.error
    ), limited
    assert limited.status == 429 and 1 <= int(limited.headers["retry-after"]) <= 60, (
        limited
    )
    assert json.loads(limited.body)["error"]["code"] == "RATE_LIMITED", limited.body
    assert limited.reuse_status == 200, limited

    # 第 1 格：到 150 秒左右被网关切断。实测 Caddy 2.11.9 回一个 499 并关闭连接；直接断开也算切断。
    slow_thread.join(READ_BODY_SECONDS + 80)
    assert slow, "slow upload did not finish"
    cut = slow[0]
    print(f"cell 1 slow upload:               {describe(cut)}")
    assert READ_BODY_SECONDS - 10 <= cut.seconds <= READ_BODY_SECONDS + 15, cut
    assert (
        cut.sent < MAX_AUDIO_BYTES
        and cut.status != 429
        and not 200 <= (cut.status or 0) < 300
    ), cut
    assert cut.status is None or cut.headers.get("connection", "").lower() == "close", (
        cut
    )
    assert not cut.headers.get("x-request-id"), cut  # 回答来自网关，不是 API
    print(
        "Gateway timeout cells passed: slow upload cut off, 10 MB upload passed, rate-limited upload got 429."
    )


def main() -> None:
    project = f"exhibition-smoke-{uuid4().hex[:10]}"
    command = [
        "docker",
        "compose",
        "-p",
        project,
        "-f",
        str(ROOT / "deploy/compose.smoke.yaml"),
    ]
    try:
        subprocess.run(
            [*command, "up", "-d", "--wait", "--wait-timeout", "120"], check=True
        )
        port = subprocess.check_output(
            [*command, "port", "gateway", "80"], text=True
        ).strip()
        assert port.startswith("127.0.0.1:")
        with httpx.Client(
            base_url=f"http://{port}", timeout=10, trust_env=False
        ) as client:
            for attempt in range(20):
                try:
                    response = client.get("/api/v1/health")
                    if response.status_code == 200:
                        break
                except httpx.TransportError:
                    pass
                if attempt == 19:
                    raise RuntimeError("Gateway did not become ready")
                time.sleep(0.5)
            assert response.json()["status"] == "ok"
            assert response.headers["x-request-id"] == response.json()["request_id"]
            assert client.get("/api/v1/ready").status_code == 503
            assert client.get("/api/v1/exhibitions").status_code == 401
            assert client.get("/login").status_code == 200
            assert client.get("/dev/audio").status_code == 404
            assert client.get("/dev/health").status_code == 404
        check_gateway_timeouts(int(port.rsplit(":", 1)[1]))
        # 放在最后：前面所有经网关的请求和这段时间里的每次健康检查都算在内。
        check_proxy_variables_are_ignored(command)
        # 与 API 镜像同样的非 root/只读环境，复用现有虚构音频生成器验证 PyAV 子进程。
        audio_check = (
            "import sys,asyncio; sys.path.insert(0,'/checks'); "
            "from audio_samples import make_audio; "
            "from app.modules.capture.infrastructure.inspector import ProcessAudioInspector; "
            "duration=asyncio.run(ProcessAudioInspector().inspect(make_audio(),'audio/webm')); "
            "assert 900 <= duration <= 1500; print('Linux audio decode passed')"
        )
        subprocess.run(
            [
                "docker",
                "run",
                "--rm",
                "--read-only",
                "--tmpfs",
                "/tmp:size=64m,mode=1777",
                "--mount",
                f"type=bind,source={ROOT / 'backend/tests/audio_samples.py'},target=/checks/audio_samples.py,readonly",
                "exhibition-leads-api:local",
                "python",
                "-c",
                audio_check,
            ],
            check=True,
        )
        print(
            "Container smoke passed: gateway, login, auth rejection, readiness, hidden dev pages, "
            "gateway timeouts, proxy variables ignored, audio."
        )
    except Exception:
        # 栈起不来或网关不回答时，先看诱饵：健康检查或网关读了代理变量，请求就在这里。
        try:
            print(f"Smoke failed. Decoy proxy received: {decoy_requests(command)}")
        except (subprocess.SubprocessError, OSError, ValueError, KeyError) as exc:
            # 诱饵容器还没建出来等情况，不盖住原来的错误
            print(f"Smoke failed. Decoy log unavailable: {exc!r}")
        raise
    finally:
        # 仅本次随机项目；同时移除镜像声明的匿名卷，不触碰生产证书卷。
        subprocess.run([*command, "down", "--volumes", "--remove-orphans"], check=True)


if __name__ == "__main__":
    main()

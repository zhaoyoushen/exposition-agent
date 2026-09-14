"""无生产凭证的 Linux 镜像冒烟；只创建并删除本次随机项目的临时容器。

先构建 exhibition-leads-api:local 和 exhibition-leads-web:local。
不验证公网 HTTPS/真实 Supabase/模型；需要运行中的 Docker Desktop 或 Engine。
"""

import subprocess
import time
from pathlib import Path
from uuid import uuid4

import httpx

ROOT = Path(__file__).resolve().parents[1]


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
            "Container smoke passed: gateway, login, auth rejection, readiness, hidden dev pages, audio."
        )
    finally:
        # 仅本次随机项目；同时移除镜像声明的匿名卷，不触碰生产证书卷。
        subprocess.run([*command, "down", "--volumes", "--remove-orphans"], check=True)


if __name__ == "__main__":
    main()

"""验证本机 Ollama 到容器地址转换，不读取或输出本机真实配置。"""

import importlib.util
from pathlib import Path


def test_ollama_compose_host_conversion():
    path = Path(__file__).resolve().parents[2] / "scripts/configure-compose.py"
    spec = importlib.util.spec_from_file_location("compose_configuration", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    for url in ("http://localhost:11434", "http://127.0.0.1:11434", "http://[::1]:11434"):
        assert module.container_ollama_url(url) == "http://host.docker.internal:11434"
    assert (
        module.container_ollama_url("http://localhost:11435") == "http://host.docker.internal:11435"
    )
    assert module.container_ollama_url("http://ollama:11434") == "http://ollama:11434"

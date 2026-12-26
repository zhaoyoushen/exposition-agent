"""应用所有对外 HTTP 客户端的唯一构造处（EA-SEC-07）。

为什么集中在一处：httpx 默认 ``trust_env=True``，会读 ``HTTP_PROXY``/``HTTPS_PROXY``/``ALL_PROXY``、
``NO_PROXY``、``SSL_CERT_FILE``/``SSL_CERT_DIR`` 和 ``.netrc``。服务器上只要设了代理变量，用户的登录
令牌就会经过代理。这里的客户端一律 ``trust_env=False``，不逐个屏蔽变量；是否走代理只看“用途”：

- ``AUTH``：到 Supabase Auth 核对用户令牌，永远不走代理；
- ``OWN_SERVER``：自己的服务器（Ollama），永远不走代理；
- ``PROVIDER``：外部模型和转写供应商，只在设置了 ``PROVIDER_HTTP_PROXY`` 时走代理。

``backend/src`` 的其他文件不能自己构造 HTTP 客户端，``tests/test_outbound_guard.py`` 用语法树检查。

.NET 类比：类似 ``IHttpClientFactory`` 的命名客户端，按名字决定 ``HttpClientHandler`` 的
``Proxy`` 和 ``UseProxy``。差异：这里不做连接池轮换，
调用方用 ``async with`` 自己管理客户端的生命周期。
"""

import logging
from enum import StrEnum

import httpx
from pydantic import SecretStr

logger = logging.getLogger("uvicorn.error")


NO_PROXY = SecretStr("")


class Purpose(StrEnum):
    """对外请求的用途；新增用途时必须在这里明确它能不能走代理。"""

    AUTH = "auth"
    OWN_SERVER = "own_server"
    PROVIDER = "provider"


class OutboundHttp:
    """按用途构造 HTTP 客户端；构造本身不联网。

    输入是已校验的 ``PROVIDER_HTTP_PROXY``（空值表示不走代理）。代理地址可能带用户名和密码，
    只保存在 ``SecretStr`` 里，不写日志。
    """

    def __init__(self, provider_proxy: SecretStr = NO_PROXY):
        self._provider_proxy = provider_proxy

    def _proxy(self, purpose: Purpose) -> str | None:
        """唯一的代理规则：只有 PROVIDER 能拿到代理地址，其他用途一律直连。"""
        if purpose is Purpose.PROVIDER:
            return self._provider_proxy.get_secret_value() or None
        return None

    def async_client(
        self, purpose: Purpose, *, timeout: float, follow_redirects: bool = False
    ) -> httpx.AsyncClient:
        """返回未打开的异步客户端；调用方负责关闭（``async with``）。"""
        return httpx.AsyncClient(
            trust_env=False,
            proxy=self._proxy(purpose),
            timeout=timeout,
            follow_redirects=follow_redirects,
        )

    def sync_client(
        self, purpose: Purpose, *, timeout: float, follow_redirects: bool = False
    ) -> httpx.Client:
        """同步客户端：只给要求同时传入两种客户端的 SDK（OpenRouter）用。"""
        return httpx.Client(
            trust_env=False,
            proxy=self._proxy(purpose),
            timeout=timeout,
            follow_redirects=follow_redirects,
        )

    def log_policy(self) -> None:
        """启动时每个用途记一行代理开或关；绝不记录代理地址。"""
        for purpose in Purpose:
            logger.info(
                "outbound_http purpose=%s proxy=%s",
                purpose.value,
                "on" if self._proxy(purpose) else "off",
            )

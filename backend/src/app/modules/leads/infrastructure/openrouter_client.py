"""把工厂构造的 HTTP 客户端交给 OpenRouter SDK。

SDK 没收到 ``client``/``async_client`` 时会自己建 httpx 客户端，并读取代理环境变量；所以两个都要传。
SDK 不关闭外面传入的客户端，由这里的 ``with`` 负责关闭。
"""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from openrouter import OpenRouter
from pydantic import SecretStr

from app.shared.infrastructure.outbound import OutboundHttp, Purpose


@asynccontextmanager
async def openrouter_client(
    http: OutboundHttp, api_key: SecretStr, timeout_ms: int
) -> AsyncIterator[OpenRouter]:
    """产出一次调用使用的 SDK 客户端，退出时关闭全部连接；进入时不联网。

    SDK 的“省略重试配置”仍可能启用默认重试，显式 None 禁用。跟随重定向与 SDK 自建客户端的行为一致。
    """
    options = {"timeout": timeout_ms / 1000, "follow_redirects": True}
    with http.sync_client(Purpose.PROVIDER, **options) as sync_client:
        async with http.async_client(Purpose.PROVIDER, **options) as async_client:
            with OpenRouter(
                api_key=api_key.get_secret_value(),
                retry_config=None,
                timeout_ms=timeout_ms,
                client=sync_client,
                async_client=async_client,
            ) as client:
                async with client:
                    yield client

"""通过 Supabase Auth 验证令牌；绝不只 decode JWT 后信任用户 ID。"""

from uuid import UUID

import httpx

from app.modules.identity.application.ports import (
    AuthenticationUnavailable,
    InvalidToken,
    Principal,
)


class SupabaseTokenVerifier:
    def __init__(self, client: httpx.AsyncClient, url: str, key: str):
        self.client, self.url, self.key = client, url.rstrip("/"), key

    async def verify(self, token: str) -> Principal:
        """Auth 服务负责签名和有效期校验，支持本地与云端签名方案。

        代价是每个受保护请求多一次网络验证；以后可在此适配器内增加 JWKS
        校验，应用层 Principal 和业务用例不需要随之修改。
        """
        if not self.key:
            raise AuthenticationUnavailable()
        try:
            response = await self.client.get(
                f"{self.url}/auth/v1/user",
                headers={"apikey": self.key, "Authorization": f"Bearer {token}"},
            )
        except httpx.RequestError as exc:
            raise AuthenticationUnavailable() from exc
        if response.status_code in (401, 403):
            raise InvalidToken()
        if response.status_code != 200:
            raise AuthenticationUnavailable()
        try:
            return Principal(UUID(response.json()["id"]))
        except (ValueError, KeyError, TypeError) as exc:
            raise AuthenticationUnavailable() from exc

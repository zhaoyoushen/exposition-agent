"""认证用例的最小契约，作用类似 .NET interface。"""

from dataclasses import dataclass
from typing import Protocol
from uuid import UUID


@dataclass(frozen=True)
class Principal:
    """已经由认证服务验证的身份，不从请求 body 构造。"""

    user_id: UUID


class TokenVerifier(Protocol):
    async def verify(self, token: str) -> Principal: ...


class InvalidToken(Exception):
    pass


class AuthenticationUnavailable(Exception):
    pass

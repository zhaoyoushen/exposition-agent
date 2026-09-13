"""客户确认的领域规则；不依赖 ORM、HTTP 或模型供应商。"""

from dataclasses import dataclass
from uuid import UUID

from app.shared.domain.errors import Conflict as Conflict


@dataclass(frozen=True)
class LeadVersion:
    id: UUID
    version: int

    def require_version(self, expected: int) -> None:
        if self.version != expected:
            raise Conflict("客户已被更新，请重新加载后核对；当前输入尚未覆盖服务器数据。")

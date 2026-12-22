"""展会规则与数据；不依赖 FastAPI、SQLAlchemy 或 Supabase。

展会属于团队（team_id），created_by 是创建人：任何成员都能创建，创建人或管理员能修改（Q4）。
"""

from dataclasses import dataclass
from datetime import date, datetime
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from app.shared.domain.errors import InvalidInput


@dataclass(frozen=True)
class Exhibition:
    id: UUID
    team_id: UUID
    created_by: UUID
    name: str
    timezone: str
    start_date: date | None
    end_date: date | None
    default_owner_name: str | None
    created_at: datetime
    updated_at: datetime

    def __post_init__(self) -> None:
        if not self.name.strip() or len(self.name) > 120:
            raise InvalidInput("展会名称需要 1–120 个字符。")
        if self.start_date and self.end_date and self.end_date < self.start_date:
            raise InvalidInput("结束日期不能早于开始日期。")
        try:
            ZoneInfo(self.timezone)
        except (ZoneInfoNotFoundError, ValueError) as exc:
            raise InvalidInput("请选择有效的 IANA 时区，例如 Europe/Paris。") from exc

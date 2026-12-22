"""浏览器 e2e 的测试账号清理入口。

在 backend/ 下运行：``python tests/cleanup_test_users.py <user_id> ...``。

apps/web/tests 里的 Playwright 测试结束时调用它。逻辑全部在 ``team_support.delete_test_users``，
与后端集成测试共用：先删这些账号所在的团队，再删账号；只允许本机 Supabase，
团队里混有其他成员时报错退出（退出码 1）且什么都不删。

本机连接信息来自 backend/.env（``Settings``，迁移角色连接串）和本地 Supabase CLI 状态
（service role key），并核对两者指向同一个本机 Supabase。
"""

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "src")]

from team_support import (  # noqa: E402
    CleanupRefused,
    admin_url,
    delete_test_users,
    local_supabase_status,
    require_local,
)

from app.shared.infrastructure.config import Settings  # noqa: E402


def main(user_ids: list[str]) -> int:
    settings = Settings()
    try:
        require_local(settings.supabase_url, "Auth")
        status = local_supabase_status()
        if status["API_URL"].rstrip("/") != settings.supabase_url.rstrip("/"):
            raise CleanupRefused("backend/.env 与正在运行的本地 Supabase 不一致，拒绝清理。")
        key = status["SERVICE_ROLE_KEY"]
        delete_test_users(
            admin_url(settings),
            settings.supabase_url.rstrip("/") + "/auth/v1",
            {"apikey": key, "Authorization": "Bearer " + key},
            user_ids,
        )
    except CleanupRefused as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

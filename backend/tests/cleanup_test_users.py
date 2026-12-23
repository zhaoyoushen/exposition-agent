"""浏览器 e2e 的测试账号清理入口。

在 backend/ 下运行：``python tests/cleanup_test_users.py <user_id> ...``。

apps/web/tests 里的 Playwright 测试结束时调用它。逻辑全部在 ``team_support.delete_test_users``，
与后端集成测试共用：先删这些账号所在的团队，再删账号；只允许本机 Supabase，
团队里混有其他成员时报错退出（退出码 1）且什么都不删。

本机连接信息来自 backend/.env（``Settings``，迁移角色连接串）和本地 Supabase CLI 状态
（service role key）。数据库和 Auth 地址都必须与 ``supabase status`` 报告的本机栈一致；
连接经 ``local_stack``，PG*/代理环境变量改不了目标（EA-SEC-05），PGSERVICE/PGSERVICEFILE
已设置时拒绝。所有拒绝都是退出码 1，stderr 一行原因。
"""

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# local_stack 在仓库的 scripts/ 下（EA-SEC-05 后续 PR 从 backend/tests 移过去）。
sys.path[:0] = [str(HERE), str(HERE.parent / "src"), str(HERE.parents[1] / "scripts")]

from local_stack import CleanupRefused, stack_status  # noqa: E402
from team_support import admin_url, delete_test_users  # noqa: E402

from app.shared.infrastructure.config import Settings  # noqa: E402


def main(user_ids: list[str]) -> int:
    settings = Settings()
    try:
        key = stack_status()["SERVICE_ROLE_KEY"]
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

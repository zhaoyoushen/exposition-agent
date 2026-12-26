"""把测试账号的邮件验证码发送时间往前拨，用来测验证码过期（EA-SEC-06）。

在 backend/ 下运行：``python tests/age_auth_code.py <email> <confirmation|recovery> <seconds>``。

GoTrue 用 ``auth.users.<种类>_sent_at`` 加 ``otp_expiry`` 判断过期。
只改 ``@example.test`` 邮箱的一行；
连接经 ``local_stack.connect_local``，只到 ``supabase status`` 报告的本机栈（EA-SEC-05）。
没有正好改到一行时退出码 1。
"""

import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "src"), str(HERE.parents[1] / "scripts")]

from local_stack import CleanupRefused, connect_local  # noqa: E402
from team_support import admin_url  # noqa: E402

from app.shared.infrastructure.config import Settings  # noqa: E402

# 列名只能取自这里，不拼接命令行参数。
UPDATES = {
    "confirmation": "UPDATE auth.users SET confirmation_sent_at = now() - make_interval(secs => %s)"
    " WHERE email = %s",
    "recovery": "UPDATE auth.users SET recovery_sent_at = now() - make_interval(secs => %s)"
    " WHERE email = %s",
}


def main(email: str, kind: str, seconds: str) -> int:
    if not email.endswith("@example.test"):
        print("only @example.test accounts are allowed", file=sys.stderr)
        return 1
    try:
        with connect_local(admin_url(Settings())) as connection:
            changed = connection.execute(UPDATES[kind], (int(seconds), email)).rowcount
    except CleanupRefused as error:
        print(error, file=sys.stderr)
        return 1
    if changed != 1:
        print(f"expected one account, changed {changed}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(*sys.argv[1:]))

import { execFileSync } from "node:child_process";
import path from "node:path";

/**
 * 删除本次 e2e 创建的测试账号。
 *
 * 不能直接调用 Auth 管理接口删账号：用户第一次请求 /me 时会自动建团队，
 * `team_members.user_id → auth.users` 是 RESTRICT（ADR 0014 第 11 节，有意如此），
 * 所以必须先用迁移角色删团队，再删账号。这段逻辑只有一份，在后端
 * `backend/tests/team_support.py` 的 `delete_test_users`，这里通过
 * `backend/tests/cleanup_test_users.py` 调用它，与后端集成测试共用。
 *
 * 安全检查也在那里：只允许本机 Supabase；团队里有不是这些账号的成员时报错退出，什么都不删。
 * 失败时抛错（execFileSync 遇到非 0 退出码），让测试显示清理失败，而不是悄悄留下数据。
 * 需要 `python` 指向装好后端依赖的环境（与 playwright.config.ts 启动后端的要求相同）。
 */
export function cleanupTestUsers(userIds: string[]): void {
  if (!userIds.length) return;
  execFileSync("python", ["tests/cleanup_test_users.py", ...userIds], {
    cwd: path.resolve(__dirname, "../../../../backend"),
    stdio: ["ignore", "inherit", "inherit"],
  });
}

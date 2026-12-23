import { execFileSync } from "node:child_process";
import path from "node:path";
import { cleanupTestUsers } from "./cleanup-users";
import { runId, stackStatus } from "./invite-stack";

/**
 * playwright.invites.config.ts 的 globalTeardown：删除本次运行创建的测试账号，再恢复 next dev 改写的文件。
 *
 * 为什么按“运行编号”找账号，而不是让每个测试自己记下账号：有的账号是在界面上注册的
 * （测试拿不到用户 ID），测试失败时 Playwright 也会换掉工作进程，内存里的记录会丢。
 * 邮箱里带本次运行编号（invite-stack.ts 的 testEmail），这里经 Auth 管理接口列出全部账号，
 * 只挑出带这个编号的，交给后端共用的清理逻辑（先删团队再删账号，团队里混有别的成员就拒绝，见 cleanup-users.ts）。
 * 清理失败会抛错，让这次运行显示失败，而不是悄悄留下数据。
 */
export default async function teardown() {
  try {
    if (process.env.TEST_LOCAL_SUPABASE !== "1") return;
    const s = stackStatus();
    const marker = `e2e-${runId()}-`;
    const ids: string[] = [];
    for (let pageNo = 1; ; pageNo++) {
      const r = await fetch(`${s.API_URL}/auth/v1/admin/users?page=${pageNo}&per_page=500`, {
        headers: { apikey: s.SERVICE_ROLE_KEY, Authorization: `Bearer ${s.SERVICE_ROLE_KEY}` },
      });
      if (!r.ok) throw new Error(`listing test users failed: HTTP ${r.status}`);
      const users = ((await r.json()).users ?? []) as { id: string; email?: string }[];
      ids.push(...users.filter((u) => u.email?.startsWith(marker)).map((u) => u.id));
      if (users.length < 500) break;
    }
    cleanupTestUsers(ids);
  } finally {
    // 与 playwright.config.ts 的 globalTeardown 相同：恢复 next dev 改写的文件（ES 模块脚本，单独用 node 运行）。
    execFileSync(
      process.execPath,
      [path.resolve(__dirname, "../../scripts/restore-generated.mjs")],
      {
        stdio: "inherit",
      },
    );
  }
}

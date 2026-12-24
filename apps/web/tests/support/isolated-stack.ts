/**
 * 真实后端的浏览器测试（playwright.workflow.config.ts）只能用隔离的测试栈，不能碰开发者自己的栈
 * （项目 exhibition-leads，API 54321、数据库 54322）。
 *
 * 两处都要指向同一个隔离栈，缺一不可：
 * - 测试里建账号、清理账号用的 `supabase status`：由 `TEST_SUPABASE_WORKDIR` 指定
 *   （`scripts/test-integration.py --keep` 生成的 `.tools/supabase-test`）；
 * - 配置启动的后端：读环境变量 `DATABASE_URL`、`SUPABASE_URL`（环境变量优先于 backend/.env）。
 *   不设置时后端会用 backend/.env，通常就是开发者的栈；本机 Supabase 默认的 JWT 密钥相同，
 *   隔离栈签发的登录令牌在开发者的栈上也能通过，数据会写进开发者的数据库。
 *
 * 所以：配置加载时（启动后端之前）先检查环境变量；测试开始时再核对 `supabase status` 和环境变量
 * 是同一个栈。任何一项不满足就报错退出，不建账号、不发请求。
 */

const OWNER_PORTS = new Set(["54321", "54322"]);

function port(url: string): string {
  const parsed = new URL(url.replace(/^postgresql(\+\w+)?:/, "http:"));
  return parsed.port || (parsed.protocol === "https:" ? "443" : "80");
}

function host(url: string): string {
  return new URL(url.replace(/^postgresql(\+\w+)?:/, "http:")).hostname;
}

/** 配置加载时调用：环境变量必须齐全，并且都指向本机、不是开发者的栈。 */
export function requireIsolatedStackEnv(env: NodeJS.ProcessEnv = process.env): void {
  const problems: string[] = [];
  if (!env.TEST_SUPABASE_WORKDIR)
    problems.push("TEST_SUPABASE_WORKDIR 没有设置（应指向隔离测试栈，例如 .tools/supabase-test）");
  for (const key of ["DATABASE_URL", "SUPABASE_URL"] as const) {
    const value = env[key];
    if (!value) {
      problems.push(`${key} 没有设置（后端会退回 backend/.env，可能是开发者自己的栈）`);
      continue;
    }
    if (host(value) !== "127.0.0.1") problems.push(`${key} 不是 127.0.0.1`);
    if (OWNER_PORTS.has(port(value))) problems.push(`${key} 在 54321/54322（开发者自己的栈）`);
  }
  if (problems.length)
    throw new Error(`拒绝运行真实后端的浏览器测试：\n- ${problems.join("\n- ")}`);
}

/** 测试开始时调用：`supabase status` 解析到的栈必须就是后端用的那个。 */
export function requireSameStack(
  status: { API_URL: string; DB_URL: string },
  env: NodeJS.ProcessEnv = process.env,
): void {
  requireIsolatedStackEnv(env);
  const problems: string[] = [];
  if (OWNER_PORTS.has(port(status.API_URL)) || OWNER_PORTS.has(port(status.DB_URL)))
    problems.push(`supabase status 解析到开发者自己的栈（${status.API_URL}）`);
  if (port(status.API_URL) !== port(env.SUPABASE_URL!))
    problems.push("SUPABASE_URL 和 supabase status 的 API 端口不同");
  if (port(status.DB_URL) !== port(env.DATABASE_URL!))
    problems.push("DATABASE_URL 和 supabase status 的数据库端口不同");
  if (problems.length)
    throw new Error(`拒绝运行真实后端的浏览器测试：\n- ${problems.join("\n- ")}`);
}

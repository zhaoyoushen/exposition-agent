import { expect, test, type APIRequestContext, type Page, type Route } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { withApiUrl } from "./status-api-url";

/**
 * 邀请流程端到端测试（tests/team-invites*.spec.ts）共用的辅助函数。
 *
 * 前提：本机 Supabase 栈已启动并配置好（backend/.env、apps/web/.env.local 指向它），
 * TEST_LOCAL_SUPABASE=1；前后端由 playwright.invites.config.ts 启动。
 * 连接信息全部从 `supabase status` 读取（含本地 service role key，只放在内存里，不打印）：
 * - SUPABASE_CLI：Supabase CLI 可执行文件（CI 用 setup-cli 装的 `supabase`）；不设时用仓库根目录
 *   node_modules 里锁定版本的 CLI。与 scripts/local_supabase.py、backend/tests/team_support.py 的约定相同。
 * - TEST_SUPABASE_WORKDIR：非默认栈的 `--workdir`（同上，测试账号清理也读这个变量）。
 *
 * 测试数据全部虚构：邮箱是 e2e-<本次运行编号>-<用途>-<随机>@example.test，
 * 跑完由 invites-teardown.ts 按“本次运行编号”找出这些账号并删除。
 */

type Status = {
  API_URL: string;
  DB_URL: string;
  ANON_KEY: string;
  SERVICE_ROLE_KEY: string;
  MAILPIT_URL?: string;
  INBUCKET_URL?: string;
  PUBLISHABLE_KEY?: string;
};
export type User = { id: string; email: string; password: string; token: string };

const ROOT = path.resolve(__dirname, "../../../..");
let cached: Status | null = null;

/**
 * Supabase CLI 子进程的环境：去掉代理变量（不分大小写），关闭遥测。
 * CLI 每次运行都会向 PostHog 发遥测，设置了代理时会经代理发出（EA-SEC-05）；
 * 与 scripts/local_stack.py 的 supabase_cli_env 相同。
 */
function cliEnv(): NodeJS.ProcessEnv {
  const proxies = new Set(["http_proxy", "https_proxy", "all_proxy"]);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SUPABASE_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
  };
  for (const key of Object.keys(env)) if (proxies.has(key.toLowerCase())) delete env[key];
  return env;
}

/** 读取本机 Supabase 状态；只允许 127.0.0.1，防止对云端用户执行创建或清理。 */
export function stackStatus(): Status {
  if (cached) return cached;
  const workdir = process.env.TEST_SUPABASE_WORKDIR;
  const args = ["status", "-o", "json", ...(workdir ? ["--workdir", workdir] : [])];
  const cli = process.env.SUPABASE_CLI;
  const env = cliEnv();
  const out = cli
    ? execFileSync(cli, args, {
        cwd: ROOT,
        encoding: "utf8",
        env,
        stdio: ["ignore", "pipe", "ignore"],
      })
    : execFileSync(
        process.execPath,
        [path.join(ROOT, "node_modules/supabase/dist/supabase.js"), ...args],
        { cwd: ROOT, encoding: "utf8", env, stdio: ["ignore", "pipe", "ignore"] },
      );
  const status = withApiUrl(JSON.parse(out.slice(out.indexOf("{")))) as Status;
  if (new URL(status.API_URL).hostname !== "127.0.0.1")
    throw new Error("Only a local Supabase stack is allowed");
  cached = status;
  return status;
}
export const anonKey = () => stackStatus().PUBLISHABLE_KEY ?? stackStatus().ANON_KEY;

/** 本次运行的编号：playwright.invites.config.ts 在主进程里生成，工作进程继承同一个值。 */
export const runId = () => process.env.E2E_RUN_ID || "local";

/** 本次运行专用的虚构邮箱；清理时按其中的运行编号找回账号。 */
export const testEmail = (label: string) =>
  `e2e-${runId()}-${label}-${randomUUID().slice(0, 8)}@example.test`;
export const testPassword = (suffix = "Aa1!") => `${randomUUID()}${suffix}`;

/**
 * 经 Auth 管理接口创建一个已确认邮箱的账号并登录取 token（不经过界面，用来造数据）。
 *
 * 带 service role key 的管理接口调用一律用 Node 自带的 fetch，不用 Playwright 的 request：
 * request 发出的请求（含请求头）会写进失败用例的 trace，CI 会把 trace 作为产物上传。
 * 普通登录用的 publishable key 和测试账号的 token 本来就会出现在浏览器里，可以走 request。
 */
export async function createUser(request: APIRequestContext, label: string): Promise<User> {
  const s = stackStatus();
  const email = testEmail(label);
  const password = testPassword();
  const created = await fetch(`${s.API_URL}/auth/v1/admin/users`, {
    method: "POST",
    headers: {
      apikey: s.SERVICE_ROLE_KEY,
      Authorization: `Bearer ${s.SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  expect(created.ok, `create test user: HTTP ${created.status}`).toBeTruthy();
  const login = await request.post(`${s.API_URL}/auth/v1/token?grant_type=password`, {
    headers: { apikey: anonKey() },
    data: { email, password },
  });
  expect(login.ok()).toBeTruthy();
  return {
    id: (await created.json()).id,
    email,
    password,
    token: (await login.json()).access_token,
  };
}

/** 经前端同源代理调用后端（/api/v1 → BACKEND_ORIGIN），与页面走同一路径。 */
export async function api(
  request: APIRequestContext,
  user: User,
  method: string,
  url: string,
  data?: unknown,
  epoch?: string,
) {
  const headers: Record<string, string> = { Authorization: `Bearer ${user.token}` };
  if (epoch) headers["X-Membership-Epoch"] = epoch;
  // EA-22：新建展会必须带客户端生成的 id；造数据时没写就补一个。
  if (method === "POST" && url === "/exhibitions" && data && typeof data === "object")
    data = { id: randomUUID(), ...(data as Record<string, unknown>) };
  return request.fetch(`/api/v1${url}`, { method, headers, data });
}

export async function me(request: APIRequestContext, user: User) {
  const r = await api(request, user, "GET", "/me");
  expect(r.ok()).toBeTruthy();
  return r.json();
}

export async function newInvite(request: APIRequestContext, admin: User): Promise<string> {
  const r = await api(request, admin, "POST", "/team/invite");
  expect(r.status()).toBe(201);
  return (await r.json()).token;
}

/** 给账号造一条客户（有客户的个人团队不能加入别的团队）。 */
export async function addCustomer(request: APIRequestContext, user: User) {
  const mine = await me(request, user);
  const ex = await api(
    request,
    user,
    "POST",
    "/exhibitions",
    { name: "Fictive Expo" },
    mine.membership_epoch,
  );
  const lead = await api(
    request,
    user,
    "POST",
    `/exhibitions/${(await ex.json()).id}/leads`,
    { client_lead_id: randomUUID() },
    mine.membership_epoch,
  );
  expect(lead.status()).toBe(201);
  return mine;
}

export const linkFor = (baseURL: string, token: string) =>
  `${baseURL}/join#t=${encodeURIComponent(token)}`;

export async function signIn(page: Page, user: User, next = "") {
  await page.goto(`/login${next ? `?next=${next}` : ""}`);
  await page.getByLabel("邮箱", { exact: true }).fill(user.email);
  await page.getByLabel("密码", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
}

/** 登录后等到记录页（已登录外壳的首页）。 */
export async function signInToRecord(page: Page, user: User) {
  await signIn(page, user);
  await page.waitForURL(/\/record/);
}

/**
 * 同一个页面换账号：清掉登录状态再登录。
 * 先在当前页面清掉会话再打开 /login：带着会话打开 /login 时页面会自己跳到 /record，
 * WebKit 会把这次跳转报成“page.goto 被另一次导航打断”（Chromium 不报）。
 */
export async function switchUser(page: Page, user: User) {
  const clear = () =>
    page.evaluate(() => {
      localStorage.clear();
      sessionStorage.clear();
    });
  await page.context().clearCookies();
  if (page.url().startsWith("http")) await clear();
  await page.goto("/login");
  await clear();
  await signInToRecord(page, user);
}

/** 一个有管理员和一位成员的团队（成员经真实邀请接口加入）。 */
export async function teamWithMember(request: APIRequestContext, teamName: string) {
  const admin = await createUser(request, "admin");
  await me(request, admin);
  await api(request, admin, "PATCH", "/team", { name: teamName, request_id: randomUUID() });
  const member = await createUser(request, "member");
  const token = await newInvite(request, admin);
  expect((await api(request, member, "POST", "/invites/accept", { token })).status()).toBe(200);
  return { admin, member, token };
}

/** 一个改了名字、带有效邀请链接的团队。 */
export async function namedTeam(request: APIRequestContext, label: string) {
  const admin = await createUser(request, label);
  await me(request, admin);
  const teamName = `E2E 03b ${label} ${randomUUID().slice(0, 4)}`;
  await api(request, admin, "PATCH", "/team", { name: teamName, request_id: randomUUID() });
  return { admin, teamName, token: await newInvite(request, admin) };
}

/**
 * 某个收件人的验证码邮件（EA-SEC-06），最新的在前；等到至少 `atLeast` 封为止。
 * 用 Node 的 fetch 读：验证码是登录凭证，不进 Playwright 的 trace。
 */
export async function codeMails(email: string, atLeast: number) {
  const mail = stackStatus().MAILPIT_URL ?? stackStatus().INBUCKET_URL;
  const query = encodeURIComponent(`to:"${email}"`);
  let ids: string[] = [];
  await expect
    .poll(
      async () => {
        const found = await (await fetch(`${mail}/api/v1/search?query=${query}`)).json();
        ids = found.messages.map((m: { ID: string }) => m.ID);
        return ids.length;
      },
      { timeout: 30_000, intervals: [100, 200, 500] },
    )
    .toBeGreaterThanOrEqual(atLeast);
  return Promise.all(
    ids.map(async (id) => {
      const content = await (await fetch(`${mail}/api/v1/message/${id}`)).json();
      const raw = await (await fetch(`${mail}/api/v1/message/${id}/raw`)).text();
      const html = content.HTML as string;
      const code = html.match(/\b\d{6}\b/)?.[0];
      if (!code) throw new Error("no six-digit code in the mail");
      return { html, code, everything: html + content.Text + raw };
    }),
  );
}

export const codeHeading = (page: Page) => page.getByRole("heading", { name: "输入验证码" });

/** 从邀请页（15-14）走注册，停在 /join 上的“输入验证码”（15-15）。 */
export async function registerFromInvite(page: Page, email: string, password: string) {
  await page.getByRole("link", { name: "还没有账号，先注册" }).click();
  await page.waitForURL(/\/register\?next=(%2F|\/)join/);
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(codeHeading(page)).toBeVisible({ timeout: 30_000 });
}

export async function submitCode(page: Page, code: string) {
  await page.getByLabel("验证码", { exact: true }).fill(code);
  await page.getByRole("button", { name: "下一步", exact: true }).click();
}

/** 把最新一封邮件里的验证码填进页面，点“下一步”。 */
export async function enterCode(page: Page, email: string, atLeast = 1) {
  await submitCode(page, (await codeMails(email, atLeast))[0].code);
}

/** 在登录页填邮箱和密码，点“登录”。 */
export async function submitLogin(page: Page, email: string, password: string) {
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
}

/** 登录页：邮箱还没确认 → “发送验证码” → 输入最新一封里的验证码（26-19、26-23）。 */
export async function confirmFromLogin(page: Page, email: string, password: string) {
  await submitLogin(page, email, password);
  await expect(page.getByText("这个邮箱还没确认")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "发送验证码" }).click();
  await expect(codeHeading(page)).toBeVisible();
  await enterCode(page, email);
}

/** 在另一台设备上确认邮箱：不经过这个浏览器，直接把验证码交给 Auth 服务。 */
export async function confirmElsewhere(email: string) {
  const [mail] = await codeMails(email, 1);
  const answer = await fetch(`${stackStatus().API_URL}/auth/v1/verify`, {
    method: "POST",
    headers: { apikey: anonKey(), "Content-Type": "application/json" },
    body: JSON.stringify({ type: "signup", email, token: mail.code }),
  });
  expect(answer.status).toBe(200);
}

/** 记录页面发出的 /api/v1 请求（“方法 路径”），用来断言“只调了预览”“没有自动接受”等。 */
export function trackApi(page: Page) {
  const calls: string[] = [];
  page.on("request", (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/api/v1/"))
      calls.push(`${r.method()} ${u.pathname.replace("/api/v1", "")}`);
  });
  return calls;
}
export const count = (calls: string[], what: string) => calls.filter((c) => c === what).length;

export const confirmHeading = (page: Page, teamName: string) =>
  page.getByRole("heading", { name: `加入“${teamName}”？` });
export const pendingToken = (page: Page) =>
  page.evaluate(() => sessionStorage.getItem("pending-invite-token"));
export const firstHeading = (page: Page) => page.getByRole("heading", { level: 1 }).first();
export const memberRow = (page: Page, user: User) =>
  page.getByRole("button", { name: new RegExp(user.email.split("@")[0]) });

/** 当前焦点元素：“标签名:文字”，用于断言焦点位置。 */
export const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return `${el?.tagName ?? ""}:${(el?.textContent ?? "").trim().slice(0, 30)}`;
  });

/** 服务器处理了、但回应丢了：用这个状态码替换真正的回应。 */
export const lost = (status: number) =>
  ({
    status,
    contentType: "application/json",
    body: '{"error":{"code":"BAD_GATEWAY","message":"x"}}',
  }) as const;

export type Reason = "network" | "timeout" | "server";
export const reasons: Reason[] = ["network", "timeout", "server"];
/** “重新确认”按钮对应的原因句（states.md 通用规则“提交后结果不明确 · 查询也失败”）。 */
export const recheckText: Record<Reason, string> = {
  network: "连接不上，请检查网络后重新确认。",
  timeout: "连接超时，请重新确认。",
  server: "服务暂时不可用，请稍后再试。",
};
/** 按原因让一个请求失败：没有回应（断网）、超时（挂起，前端 8 秒后自己放弃）、服务器 503。 */
export function failWith(route: Route, reason: Reason) {
  if (reason === "network") return route.abort("internetdisconnected");
  if (reason === "timeout") return new Promise<void>(() => {});
  return route.fulfill({
    status: 503,
    contentType: "application/json",
    body: '{"error":{"code":"SERVICE_UNAVAILABLE","message":"x"}}',
  });
}

/**
 * 浏览历史里的地址（用来证明令牌没有留在历史里）。只有 Chromium 能经 CDP 读取；
 * 其他引擎返回 null，调用方跳过这一项断言（令牌不在地址栏、请求地址、存储里的断言照常执行）。
 */
export async function navigationHistory(page: Page): Promise<string[] | null> {
  if (page.context().browser()?.browserType().name() !== "chromium") return null;
  const cdp = await page.context().newCDPSession(page);
  const h = await cdp.send("Page.getNavigationHistory");
  await cdp.detach();
  return h.entries.map((e: { url: string }) => e.url);
}

/** 邀请测试都需要本机 Supabase；没有显式开启时整组跳过（与 auth-workspace.spec.ts 相同）。 */
export function requireLocalStack() {
  test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires local Supabase");
}

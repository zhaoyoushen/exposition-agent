import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  addCustomer,
  api,
  confirmElsewhere,
  confirmHeading,
  count,
  createUser,
  firstHeading,
  linkFor,
  lost,
  mailFor,
  me,
  memberRow,
  namedTeam,
  navigationHistory,
  newInvite,
  pendingToken,
  registerFromInvite,
  requireLocalStack,
  signInToRecord,
  switchUser,
  teamWithMember,
  testEmail,
  testPassword,
  trackApi,
} from "./support/invite-stack";

/*
 * EA-03b 合并后的回归用例（QA EA-QA-12 第 12、13 节）：
 * - S1–S8：补做的验收条目（第 5、12、20、23、25、26、27、31 条，“登录没成功”横幅）；S7 是数据库锁时序，不在浏览器里，没有收进来；
 * - H1–H6：D1 修复（/join 监听 hashchange，cb789ad）的复查；
 * - D3-1–D3-3：D3 修复（重试移除得到 404 后刷新成员列表，403aded）的复查。
 * D2、D4、D5 原来是 test.fixme，EA-20 实现后改成正常用例（按 QA EA-QA-14 r2 的 N1、N2、N4、N6 收紧）。
 * 用 playwright.invites.config.ts 运行，前提见 support/invite-stack.ts。
 */
requireLocalStack();

// ======================= S1–S8 =======================

test("S1 第 12 条：确认页之后状态变化（链接作废、有了客户、多了成员），再点“加入”", async ({
  page,
  request,
  baseURL,
}) => {
  test.setTimeout(240_000);
  for (const kind of ["revoked", "customer", "members"] as const) {
    const { admin, teamName, token } = await namedTeam(request, `s1${kind.slice(0, 3)}`);
    const user = await createUser(request, `s1${kind.slice(0, 3)}u`);
    const mine = await me(request, user); // 有空的个人团队 → 可以加入
    await switchUser(page, user);
    await page.goto(linkFor(baseURL!, token));
    await expect(confirmHeading(page, teamName)).toBeVisible();
    // 停在确认页时让状态变化
    if (kind === "revoked")
      expect((await api(request, admin, "DELETE", "/team/invite")).status()).toBe(204);
    if (kind === "customer") await addCustomer(request, user);
    if (kind === "members") {
      const mate = await createUser(request, "s1mate");
      const t = await newInvite(request, user);
      expect((await api(request, mate, "POST", "/invites/accept", { token: t })).status()).toBe(
        200,
      );
    }
    const calls = trackApi(page);
    await page.getByRole("button", { name: "加入", exact: true }).click();
    if (kind === "revoked") {
      await expect(firstHeading(page)).toHaveText("这个邀请链接用不了");
    } else {
      await expect(firstHeading(page)).toHaveText(`还不能加入“${teamName}”`);
      await expect(page.locator("main")).toContainText(
        kind === "customer"
          ? "你现在的团队里还有客户资料或记录。一个账号只能在一个团队里。"
          : "你所在的团队还有其他成员，需要原团队管理员先把你移除。",
      );
    }
    await expect(page.getByRole("button", { name: "加入", exact: true })).toHaveCount(0);
    expect(count(calls, "POST /invites/accept"), kind).toBe(1);
    expect(await pendingToken(page), kind).toBeNull();
    expect((await me(request, user)).team.id, kind).toBe(mine.team.id);
  }
});

/** 第一次 DELETE 断网（没到服务器）→ “没移除成功”；然后在页面背后用 API 把对方移除。 */
async function failedRemovalThenRemovedElsewhere(
  page: Page,
  request: APIRequestContext,
  label: string,
) {
  const { admin, member } = await teamWithMember(request, `E2E ${label} Fictive Team`);
  await signInToRecord(page, admin);
  await page.goto("/team");
  let first = true;
  await page.route("**/api/v1/team/members/*", (route) => {
    if (route.request().method() === "DELETE" && first) {
      first = false;
      return route.abort("internetdisconnected");
    }
    return route.fallback();
  });
  await memberRow(page, member).click();
  await page.getByRole("button", { name: "移除出团队" }).click();
  await page.getByRole("button", { name: "仍然移除" }).click();
  await expect(page.getByText("没移除成功，请再试一次。")).toBeVisible();
  await expect(page.getByRole("button", { name: "再移除一次" })).toBeVisible();
  expect((await api(request, admin, "DELETE", `/team/members/${member.id}`)).status()).toBe(200);
  return { admin, member };
}

test("S2 第 20 条：移除没成功后“再移除一次”，服务器返回 404（对方已被移除）→ 按已移除处理", async ({
  page,
  request,
}) => {
  const { member } = await failedRemovalThenRemovedElsewhere(page, request, "S2");
  const resp = page.waitForResponse(
    (r) =>
      r.url().includes(`/api/v1/team/members/${member.id}`) && r.request().method() === "DELETE",
  );
  await page.getByRole("button", { name: "再移除一次" }).click();
  expect((await resp).status()).toBe(404);
  await expect(page.locator("main [role=status]").filter({ hasText: "已移除" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(memberRow(page, member)).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("heading", { name: "团队成员" })).toBeVisible();
  await expect(memberRow(page, member)).toHaveCount(0);
});

test("S2b 对照：正常一次移除成功后，列表立即去掉这一行", async ({ page, request }) => {
  const { admin, member } = await teamWithMember(request, "E2E S2b Fictive Team");
  await signInToRecord(page, admin);
  await page.goto("/team");
  await memberRow(page, member).click();
  await page.getByRole("button", { name: "移除出团队" }).click();
  await page.getByRole("button", { name: "仍然移除" }).click();
  await expect(page.getByText(/^已移除 /)).toBeVisible();
  await expect(memberRow(page, member)).toHaveCount(0);
});

test("S3 第 23、25 条：等待页刷新 → 15-14；令牌还在；密码不在任何存储；登录、注册互切保留 next；重新注册预填邮箱", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "s3");
  const storage = () =>
    page.evaluate(() =>
      JSON.stringify({ ls: { ...localStorage }, ss: { ...sessionStorage }, c: document.cookie }),
    );
  const where = () => new URL(page.url()).pathname + new URL(page.url()).search;
  await page.goto(linkFor(baseURL!, token));
  const email = testEmail("s3");
  const password = testPassword();
  // 注册页 → 登录链接 → 注册链接：next 保留
  await page.getByRole("link", { name: "还没有账号，先注册" }).click();
  await page.waitForURL(/\/register/);
  expect(decodeURIComponent(where())).toBe("/register?next=/join");
  await page.getByRole("link", { name: "登录", exact: true }).click();
  await page.waitForURL(/\/login/);
  expect(decodeURIComponent(where())).toBe("/login?next=/join");
  await page.getByRole("link", { name: "注册账号" }).click();
  await page.waitForURL(/\/register/);
  expect(decodeURIComponent(where())).toBe("/register?next=/join");
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("heading", { name: "去邮箱确认，再回到这一页" })).toBeVisible({
    timeout: 30_000,
  });
  expect(new URL(page.url()).pathname).toBe("/join");
  expect(await storage()).not.toContain(password);
  // “邮箱填错了，重新注册”：预填刚才的邮箱，密码为空
  await page.getByRole("button", { name: "邮箱填错了，重新注册" }).click();
  await page.waitForURL(/\/register/);
  await expect(page.getByLabel("邮箱", { exact: true })).toHaveValue(email);
  await expect(page.getByLabel("密码", { exact: true })).toHaveValue("");
  // 改成另一个邮箱再注册（同一邮箱立即重注册会触发认证服务的发信频率限制），回到等待页，然后刷新
  const email2 = testEmail("s3b");
  await page.getByLabel("邮箱", { exact: true }).fill(email2);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("heading", { name: "去邮箱确认，再回到这一页" })).toBeVisible({
    timeout: 30_000,
  });
  await page.reload();
  await expect(firstHeading(page)).toHaveText("先登录，再加入团队");
  expect(await pendingToken(page)).toBe(token);
  expect(await storage()).not.toContain(password);
  // 在别处确认邮箱后，从 15-14 手动登录 → 核对 → 确认页
  await confirmElsewhere(page, (await mailFor(request, email2)).link);
  await page.getByRole("link", { name: "登录", exact: true }).click();
  await page.waitForURL(/\/login/);
  expect(decodeURIComponent(where())).toBe("/login?next=/join");
  await page.getByLabel("邮箱", { exact: true }).fill(email2);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 30_000 });
});

test("S4 第 27、26 条：等待页开着，另一个标签页登录了别的账号", async ({
  browser,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "s4");
  const other = await createUser(request, "s4other");
  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  const callsA = trackApi(a);
  await a.goto(linkFor(baseURL!, token));
  await registerFromInvite(a, testEmail("s4"), testPassword());
  const b = await ctx.newPage();
  await signInToRecord(b, other);
  // A 没有点任何按钮：发现已登录 → 核对 → 确认页，当前账号是 B 登录的账号；不接受
  await expect(confirmHeading(a, teamName)).toBeVisible({ timeout: 15_000 });
  await expect(a.getByText(/^当前账号：/)).toContainText(other.email);
  expect(count(callsA, "POST /invites/accept")).toBe(0);
  // 第 26 条（发现已登录时清空内存里的注册信息）：换账号退出后是 15-14，不是 15-15
  await a.getByRole("button", { name: "换一个账号" }).click();
  await a.getByRole("button", { name: "退出并换账号" }).click();
  await expect(firstHeading(a)).toHaveText("先登录，再加入团队");
  await ctx.close();
});

test("S5 第 31 条：15-07 状态下点“‹ 回到首页”：不发邀请请求、没有提示条、清令牌", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "s5");
  await signInToRecord(page, await createUser(request, "s5u"));
  await page.goto(linkFor(baseURL!, token));
  await expect(confirmHeading(page, teamName)).toBeVisible();
  await page.route("**/api/v1/invites/accept", async (route) => {
    await route.fetch();
    await route.fulfill(lost(502));
  });
  await page.route("**/api/v1/invites/preview", (route) => route.abort("internetdisconnected"));
  await page.route("**/api/v1/team", (route) => route.abort("internetdisconnected")); // 断网（EA-20 F1）
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByText("没能确认是否加入成功")).toBeVisible();
  const calls = trackApi(page);
  await page.getByRole("button", { name: "回到首页" }).click();
  await page.waitForURL(/\/record/);
  await page.waitForLoadState("networkidle");
  expect(new URL(page.url()).pathname).toBe("/record");
  expect(calls.filter((c) => c.includes("/invites/"))).toEqual([]);
  await expect(page.getByText(/没有加入“/)).toHaveCount(0);
  expect(await pendingToken(page)).toBeNull();
});

test("S6 等待页的“登录没成功”红色横幅：用已注册过的邮箱再注册", async ({
  page,
  request,
  baseURL,
}) => {
  const { token } = await namedTeam(request, "s6");
  const existing = await createUser(request, "s6exist"); // 已注册、已确认
  await page.goto(linkFor(baseURL!, token));
  await registerFromInvite(page, existing.email, testPassword("Bb2!")); // 新密码
  await page.getByRole("button", { name: "我已确认，登录" }).click();
  const banner = page.getByRole("alert").filter({ hasText: "登录没成功" });
  await expect(banner).toContainText("登录没成功。这个邮箱可能以前注册过，请用原来的密码登录。");
  const link = banner.getByRole("link", { name: "去登录" });
  expect(await link.getAttribute("href")).toBe("/login?next=/join");
  await link.click();
  await page.waitForURL(/\/login/);
  expect(await pendingToken(page)).toBe(token);
});

test("S8 第 26 条：内存里的邮箱和密码在登录成功、重新注册、离开加入流程之后清空（从行为上看）", async ({
  browser,
  request,
  baseURL,
}) => {
  test.setTimeout(240_000);
  // 判断方法：“没登录且内存里有刚注册的邮箱和密码”才显示 15-15，所以回到 /join 时看到 15-14 就说明已清空。
  // (a) 登录成功：确认邮箱 → “我已确认，登录” → 确认页 → 换一个账号退出
  {
    const { token } = await namedTeam(request, "s8a");
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await p.goto(linkFor(baseURL!, token));
    const email = testEmail("s8a");
    await registerFromInvite(p, email, testPassword());
    await confirmElsewhere(p, (await mailFor(request, email)).link);
    await p.getByRole("button", { name: "我已确认，登录" }).click();
    await expect(p.getByRole("heading", { name: /^加入“.*”？$/ })).toBeVisible({ timeout: 30_000 });
    await p.getByRole("button", { name: "换一个账号" }).click();
    await p.getByRole("button", { name: "退出并换账号" }).click();
    await expect(firstHeading(p)).toHaveText("先登录，再加入团队");
    await ctx.close();
  }
  // (b) 点“重新注册” → 浏览器后退回 /join（同一个文档，没有重新加载）
  {
    const { token } = await namedTeam(request, "s8b");
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await p.goto(linkFor(baseURL!, token));
    await registerFromInvite(p, testEmail("s8b"), testPassword());
    await p.getByRole("button", { name: "邮箱填错了，重新注册" }).click();
    await p.waitForURL(/\/register/);
    await p.goBack();
    await p.waitForURL(/\/join/);
    await expect(firstHeading(p)).toHaveText("先登录，再加入团队");
    await ctx.close();
  }
  // (c) 离开加入流程（点页头链接去别处），新页面一出现就后退回 /join（不停顿）。
  // 架构师第 26 条细化（2026-12-23）：别的路由替换了等待页，就算离开；最晚在新页面第一次绘制前清空。
  // 所以后退回来的必须是普通的 15-14（不是还拿着密码的 15-15），也不会自动登录。
  {
    const { token } = await namedTeam(request, "s8c");
    const ctx = await browser.newContext();
    const p = await ctx.newPage();
    await p.goto(linkFor(baseURL!, token));
    await registerFromInvite(p, testEmail("s8c"), testPassword());
    // 同一个文档的标记：后退回来的是同一个文档（应用内导航），不是重新加载（QA O4、N3）。
    await p.evaluate(() => ((window as unknown as { __s8: number }).__s8 = 1));
    const signIns: string[] = [];
    p.on("request", (r) => {
      if (r.url().includes("/auth/v1/token")) signIns.push(r.url());
    });
    await p.getByRole("link").first().click();
    await p.waitForURL((u) => u.pathname !== "/join");
    await expect(p.getByRole("heading", { name: "去邮箱确认，再回到这一页" })).toHaveCount(0);
    await p.goBack();
    await p.waitForURL(/\/join/);
    await expect(firstHeading(p)).toHaveText("先登录，再加入团队");
    expect(await p.evaluate(() => (window as unknown as { __s8?: number }).__s8)).toBe(1);
    expect(signIns).toEqual([]);
    await ctx.close();
  }
});

/*
 * S8 重复（EA-20 第 14 条，架构师对第 26 条的验收）：新页面一出现就后退，20 次里 0 次回到还拿着
 * 邮箱和密码的等待页，WebKit 和 Chromium 各至少 20 次。放在一个用例里循环 20 次，CI 的 webkit-iphone
 * 和 android-pixel 每跑一次就各得到 20 次。
 * 注册请求在浏览器里用替身回答“已注册、待确认邮箱”（不建真账号）：这里只检查前端内存的清理时机，
 * 本机 Supabase 每 5 分钟每个 IP 只允许 30 次注册和登录，20 次真注册会挤掉别的用例。真注册的路径见上面 S8 (c)。
 */
test("S8 重复 20 次：离开等待页后立即后退，回到的是普通邀请页，没有自动登录", async ({
  browser,
  request,
  baseURL,
}) => {
  test.setTimeout(300_000);
  const { token } = await namedTeam(request, "s8r");
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  await p.route("**/auth/v1/signup*", async (route) => {
    const body = route.request().postDataJSON() as { email: string };
    const now = new Date().toISOString();
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: crypto.randomUUID(),
        aud: "authenticated",
        role: "",
        email: body.email,
        email_confirmed_at: null,
        confirmation_sent_at: now,
        created_at: now,
        updated_at: now,
        app_metadata: { provider: "email", providers: ["email"] },
        user_metadata: {},
        identities: [],
      }),
    });
  });
  const signIns: string[] = [];
  p.on("request", (r) => {
    if (r.url().includes("/auth/v1/token")) signIns.push(r.url());
  });
  await p.goto(linkFor(baseURL!, token));
  const failures: number[] = [];
  for (let run = 1; run <= 20; run += 1) {
    await expect(firstHeading(p)).toHaveText("先登录，再加入团队");
    const password = testPassword();
    await registerFromInvite(p, testEmail(`s8r${run}`), password);
    if (run === 1) {
      // 邮箱和密码只在模块内存里：不在 sessionStorage、localStorage、Cookie 和地址里。
      const stored = await p.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
      expect(stored).not.toContain(password);
      expect((await ctx.cookies()).map((c) => c.value).join()).not.toContain(password);
      expect(p.url()).not.toContain(password);
    }
    await p.getByRole("link").first().click();
    await p.waitForURL((u) => u.pathname !== "/join");
    await p.goBack(); // 不停顿
    await p.waitForURL(/\/join/);
    const heading = await firstHeading(p).textContent();
    if (heading?.trim() !== "先登录，再加入团队") failures.push(run);
    if ((await p.getByRole("heading", { name: "去邮箱确认，再回到这一页" }).count()) > 0) {
      // 万一回到了等待页：记下这次失败，换个页面清掉再继续，让 20 次都跑完、报告里看到总数。
      await p.getByRole("button", { name: "邮箱填错了，重新注册" }).click();
      await p.goBack();
    }
  }
  expect(failures, `failed runs: ${failures.join(",")}`).toEqual([]);
  expect(signIns).toEqual([]);
  await ctx.close();
});

// ======================= H1–H6：D1 修复（/join 监听 hashchange）复查 =======================

/** 同一标签页“打开链接”：只改 # 片段（同文档导航），和在地址栏打开或页面内点链接一样。 */
const sameTabOpen = (page: Page, baseURL: string, token: string) =>
  page.goto(linkFor(baseURL, token));

test("H1 D1：停在“没有找到邀请链接”，同一标签页打开邀请链接 → 核对 → 确认页 → 点加入才加入；令牌不外泄；预览只 1 次", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "h1");
  const user = await createUser(request, "h1u");
  await signInToRecord(page, user);
  await page.goto("/join");
  await expect(page.getByRole("heading", { name: "没有找到邀请链接" })).toBeVisible();
  const calls = trackApi(page);
  const urls: string[] = [];
  page.on("request", (r) => urls.push(`${r.url()} ref=${r.headers()["referer"] ?? ""}`));
  await sameTabOpen(page, baseURL!, token);
  await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1000); // 确认清掉 # 之后不会再读一次
  expect(count(calls, "POST /invites/preview")).toBe(1);
  expect(count(calls, "POST /invites/accept")).toBe(0);
  expect(await pendingToken(page)).toBe(token);
  expect(page.url()).not.toContain(token);
  expect(urls.filter((u) => u.includes(token))).toEqual([]);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(token);
  expect(JSON.stringify(await page.context().cookies())).not.toContain(token);
  const history = await navigationHistory(page); // 只有 Chromium 能读
  if (history) expect(history.filter((u) => u.includes(token))).toEqual([]);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  expect(count(calls, "POST /invites/accept")).toBe(1);
  expect((await me(request, user)).team.name).toBe(teamName);
});

test("H1b D1：注册确认邮件在新标签页打开后的 15-17，同一标签页再打开邀请链接", async ({
  browser,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "h1b");
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(linkFor(baseURL!, token));
  const email = testEmail("h1b");
  await registerFromInvite(page, email, testPassword());
  await page.close(); // 原页面关掉
  const tab = await ctx.newPage();
  const calls = trackApi(tab);
  await tab.goto((await mailFor(request, email)).link);
  await expect(tab.getByRole("heading", { name: "没有找到邀请链接" })).toBeVisible({
    timeout: 30_000,
  });
  await sameTabOpen(tab, baseURL!, token);
  await expect(confirmHeading(tab, teamName)).toBeVisible({ timeout: 15_000 });
  expect(count(calls, "POST /invites/accept")).toBe(0);
  await tab.getByRole("button", { name: "加入", exact: true }).click();
  await expect(tab.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  await ctx.close();
});

test("H2 停在链接 A 的确认页，同一标签页打开链接 B：显示 B，点加入加入 B", async ({
  page,
  request,
  baseURL,
}) => {
  const a = await namedTeam(request, "h2a");
  const b = await namedTeam(request, "h2b");
  const user = await createUser(request, "h2u");
  await signInToRecord(page, user);
  await page.goto(linkFor(baseURL!, a.token));
  await expect(confirmHeading(page, a.teamName)).toBeVisible();
  const calls = trackApi(page);
  await sameTabOpen(page, baseURL!, b.token);
  await expect(confirmHeading(page, b.teamName)).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(1000);
  expect(count(calls, "POST /invites/preview")).toBe(1);
  expect(count(calls, "POST /invites/accept")).toBe(0);
  expect(await pendingToken(page)).toBe(b.token);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${b.teamName}”` })).toBeVisible();
  expect(count(calls, "POST /invites/accept")).toBe(1);
  expect((await me(request, user)).team.name).toBe(b.teamName);
});

/*
 * H3：正在加入 A 时同一标签页打开 B。这里只断言已确定的规则“不经点击不接受”：
 * 打开 B 之后不会自动发出 B 的接受。先告诉用户 A 的结果（D4，EA-20）见文件末尾的 D4 用例。
 */
for (const mode of ["before-server", "after-server"] as const) {
  test(`H3 正在加入 A（接受挂起，${mode}）时同一标签页打开 B：不自动接受 B`, async ({
    page,
    request,
    baseURL,
  }) => {
    const a = await namedTeam(request, `h3a${mode.slice(0, 1)}`);
    const b = await namedTeam(request, `h3b${mode.slice(0, 1)}`);
    const user = await createUser(request, `h3u${mode.slice(0, 1)}`);
    await signInToRecord(page, user);
    await page.goto(linkFor(baseURL!, a.token));
    await expect(confirmHeading(page, a.teamName)).toBeVisible();
    const accepted: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/v1/invites/accept")) accepted.push(r.postData() ?? "");
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let serverStatus = 0;
    await page.route("**/api/v1/invites/accept", async (route) => {
      if (mode === "after-server") {
        const res = await route.fetch(); // A 已在服务器上处理
        serverStatus = res.status();
        await gate;
        await route.fulfill({ response: res }).catch(() => {});
      } else {
        await gate; // 请求还在浏览器里
        await route.continue().catch(() => {});
      }
    });
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await expect(page.getByRole("button", { name: "正在加入" })).toBeVisible();
    if (mode === "after-server") await expect.poll(() => serverStatus).toBe(200);
    await sameTabOpen(page, baseURL!, b.token);
    await page.waitForTimeout(2000);
    release();
    await page.waitForTimeout(2500);
    expect(accepted).toHaveLength(1); // 只有点击 A 时那一次
    expect(accepted[0]).toContain(a.token);
    expect(accepted.join()).not.toContain(b.token);
  });
}

test("H4 15-07、已加入、拒绝页、链接无效页上换 hash：重新核对，从不自动接受", async ({
  page,
  request,
  baseURL,
}) => {
  test.setTimeout(240_000);
  // 15-07（A 其实已加入）→ 打开 B：核对 B 得到“还不能加入 B”
  {
    const a = await namedTeam(request, "h4a");
    const b = await namedTeam(request, "h4b");
    await switchUser(page, await createUser(request, "h4u1"));
    await page.goto(linkFor(baseURL!, a.token));
    await expect(confirmHeading(page, a.teamName)).toBeVisible();
    await page.route("**/api/v1/invites/accept", async (route) => {
      await route.fetch();
      await route.fulfill(lost(502));
    });
    await page.route("**/api/v1/invites/preview", (route) => route.abort("internetdisconnected"));
    await page.route("**/api/v1/team", (route) => route.abort("internetdisconnected")); // 断网（EA-20 F1）
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await expect(page.getByText("没能确认是否加入成功")).toBeVisible();
    await page.unrouteAll({ behavior: "ignoreErrors" });
    const calls = trackApi(page);
    await sameTabOpen(page, baseURL!, b.token);
    await expect(firstHeading(page)).toHaveText(`还不能加入“${b.teamName}”`);
    expect(count(calls, "POST /invites/preview")).toBe(1);
    expect(count(calls, "POST /invites/accept")).toBe(0);
  }
  // 已加入 A → 打开 B：“还不能加入 B”；再打开 A：“你已经在 A 里了”
  {
    const a = await namedTeam(request, "h4c");
    const b = await namedTeam(request, "h4d");
    await switchUser(page, await createUser(request, "h4u2"));
    await page.goto(linkFor(baseURL!, a.token));
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await expect(page.getByRole("heading", { name: `已加入“${a.teamName}”` })).toBeVisible();
    const calls = trackApi(page);
    await sameTabOpen(page, baseURL!, b.token);
    await expect(firstHeading(page)).toHaveText(`还不能加入“${b.teamName}”`);
    await sameTabOpen(page, baseURL!, a.token);
    await expect(firstHeading(page)).toHaveText(`你已经在“${a.teamName}”里了`);
    expect(count(calls, "POST /invites/accept")).toBe(0);
  }
  // 拒绝页（个人团队有客户）→ 打开 B：“还不能加入 B”
  {
    const a = await namedTeam(request, "h4e");
    const b = await namedTeam(request, "h4f");
    const u = await createUser(request, "h4u3");
    await addCustomer(request, u);
    await switchUser(page, u);
    await page.goto(linkFor(baseURL!, a.token));
    await expect(page.getByRole("heading", { name: `还不能加入“${a.teamName}”` })).toBeVisible();
    const calls = trackApi(page);
    await sameTabOpen(page, baseURL!, b.token);
    await expect(firstHeading(page)).toHaveText(`还不能加入“${b.teamName}”`);
    expect(count(calls, "POST /invites/accept")).toBe(0);
  }
  // 链接无效页 → 打开 B：B 的确认页
  {
    const b = await namedTeam(request, "h4g");
    await switchUser(page, await createUser(request, "h4u4"));
    await page.goto(`/join#t=${"Q".repeat(43)}`);
    await expect(page.getByRole("heading", { name: "这个邀请链接用不了" })).toBeVisible();
    const calls = trackApi(page);
    await sameTabOpen(page, baseURL!, b.token);
    await expect(confirmHeading(page, b.teamName)).toBeVisible();
    expect(count(calls, "POST /invites/accept")).toBe(0);
  }
});

test("H5 未登录页（15-14）和等待页（15-15）上换 hash：令牌更新、不发邀请请求，登录后核对的是新令牌", async ({
  browser,
  request,
  baseURL,
}) => {
  // 15-14
  {
    const a = await namedTeam(request, "h5a");
    const b = await namedTeam(request, "h5b");
    const u = await createUser(request, "h5u");
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(linkFor(baseURL!, a.token));
    await expect(page.getByRole("heading", { name: "先登录，再加入团队" })).toBeVisible();
    const calls = trackApi(page);
    await sameTabOpen(page, baseURL!, b.token);
    await expect.poll(() => pendingToken(page)).toBe(b.token);
    await expect(firstHeading(page)).toHaveText("先登录，再加入团队");
    expect(calls.filter((c) => c.includes("/invites/"))).toEqual([]);
    await page.getByRole("link", { name: "登录", exact: true }).click();
    await page.getByLabel("邮箱", { exact: true }).fill(u.email);
    await page.getByLabel("密码", { exact: true }).fill(u.password);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(confirmHeading(page, b.teamName)).toBeVisible({ timeout: 30_000 });
    await ctx.close();
  }
  // 15-15
  {
    const a = await namedTeam(request, "h5c");
    const b = await namedTeam(request, "h5d");
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(linkFor(baseURL!, a.token));
    const email = testEmail("h5");
    await registerFromInvite(page, email, testPassword());
    const calls = trackApi(page);
    await sameTabOpen(page, baseURL!, b.token);
    await expect.poll(() => pendingToken(page)).toBe(b.token);
    await expect(firstHeading(page)).toHaveText("去邮箱确认，再回到这一页");
    expect(calls.filter((c) => c.includes("/invites/"))).toEqual([]);
    await confirmElsewhere(page, (await mailFor(request, email)).link);
    await page.getByRole("button", { name: "我已确认，登录" }).click();
    await expect(confirmHeading(page, b.teamName)).toBeVisible({ timeout: 30_000 });
    expect(count(calls, "POST /invites/accept")).toBe(0);
    await ctx.close();
  }
});

/*
 * H6：hash 变成空或不是令牌时页面不变、不发请求。QA 的观察 O1（`#t=%20` 会把空格当令牌去核对，
 * 得到“这个邀请链接用不了”）与粘贴框规则一致、不算缺陷，但也不是定好的行为，所以不收进来。
 */
test("H6 hash 变成空、不是令牌、空令牌；浏览器后退和前进；其他页面的普通 hash：不发邀请请求", async ({
  page,
  request,
  baseURL,
}) => {
  const a = await namedTeam(request, "h6a");
  await signInToRecord(page, await createUser(request, "h6u"));
  await page.goto(linkFor(baseURL!, a.token));
  await expect(confirmHeading(page, a.teamName)).toBeVisible();
  const calls = trackApi(page);
  for (const h of ["#", "#abc", "#t=", "#x=1"]) {
    await page.evaluate((v) => {
      location.hash = v;
    }, h);
    await page.waitForTimeout(800);
    await expect(confirmHeading(page, a.teamName), h).toBeVisible();
  }
  for (const step of ["back", "back", "forward"] as const) {
    if (step === "back") await page.goBack().catch(() => null);
    else await page.goForward().catch(() => null);
    await page.waitForTimeout(800);
  }
  expect(calls.filter((c) => c.includes("/invites/"))).toEqual([]);
  // 其他页面的普通 hash
  await page.goto("/record");
  await page.waitForLoadState("networkidle");
  const other = trackApi(page);
  for (const p of ["/record#foo", "/team#bar", `/record#t=${a.token}`]) {
    await page.goto(p);
    await page.waitForTimeout(800);
  }
  expect(other.filter((c) => c.includes("/invites/"))).toEqual([]);
});

// ======================= D3：重试移除得到 404 后刷新成员列表（403aded） =======================

test("D3-1 重试移除得到 404：提示已移除、面板关闭、那一行立即消失、只读一次成员列表", async ({
  page,
  request,
}) => {
  const { member } = await failedRemovalThenRemovedElsewhere(page, request, "D3 a");
  const calls = trackApi(page);
  await page.getByRole("button", { name: "再移除一次" }).click();
  await expect(page.getByText(/^已移除 /)).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(memberRow(page, member)).toHaveCount(0);
  expect(count(calls, `DELETE /team/members/${member.id}`)).toBe(1);
  expect(count(calls, "GET /team/members")).toBeGreaterThanOrEqual(1);
});

/*
 * D3-2：404 之后读取成员列表也失败。“已移除”的结论、不卡住、刷新后一致是确定的，断言这些；
 * 这时列表可能不是最新的（D5），EA-20 显示“成员列表可能不是最新的”，见文件末尾的 D5 用例。
 */
for (const how of ["network", "server"] as const) {
  test(`D3-2 404 之后读取成员列表也失败（${how}）：仍提示已移除、不卡住，刷新后列表一致`, async ({
    page,
    request,
  }) => {
    const { member } = await failedRemovalThenRemovedElsewhere(page, request, `D3 b${how}`);
    await page.route("**/api/v1/team/members", (route) =>
      route.request().method() !== "GET"
        ? route.fallback()
        : how === "network"
          ? route.abort("internetdisconnected")
          : route.fulfill({
              status: 503,
              contentType: "application/json",
              body: '{"error":{"code":"SERVICE_UNAVAILABLE","message":"x"}}',
            }),
    );
    await page.getByRole("button", { name: "再移除一次" }).click();
    await expect(page.locator("main [role=status]").filter({ hasText: "已移除" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /正在/ })).toHaveCount(0);
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.reload();
    await expect(page.getByRole("heading", { name: "团队成员" })).toBeVisible();
    await expect(memberRow(page, member)).toHaveCount(0);
  });
}

test("D3-3 404 之后刷新的列表与服务器一致（背后又加了一个人）", async ({ page, request }) => {
  const { admin, member } = await failedRemovalThenRemovedElsewhere(page, request, "D3 c");
  const extra = await createUser(request, "d3extra");
  expect(
    (
      await api(request, extra, "POST", "/invites/accept", {
        token: await newInvite(request, admin),
      })
    ).status(),
  ).toBe(200);
  await page.getByRole("button", { name: "再移除一次" }).click();
  await expect(page.getByText(/^已移除 /)).toBeVisible();
  await expect(memberRow(page, member)).toHaveCount(0);
  await expect(memberRow(page, extra)).toBeVisible();
  const server = await (await api(request, admin, "GET", "/team/members")).json();
  await expect(page.getByRole("region", { name: "成员列表" }).getByRole("button")).toHaveCount(
    server.items.length,
  );
});

// ======================= D2、D4、D5（EA-20 实现，原来是 test.fixme） =======================

/**
 * 结果有没有让读屏知道：焦点在这个标题上，或者标题文字出现在一个 live 区域
 * （role=status / role=alert / aria-live 不是 off）里。两种都算（EA-20 用的是焦点移到标题）。
 * N1：live 区域不能包住整页（例如挂在 <body> 上）——它的文字长度要和标题接近，不然会把整页再读一遍。
 */
async function announced(page: Page, heading: string) {
  return page.evaluate((text) => {
    const h1 = [...document.querySelectorAll("h1")].find((h) => h.textContent?.trim() === text);
    if (h1 && document.activeElement === h1) return true;
    return [
      ...document.querySelectorAll(
        '[role="status"],[role="alert"],[aria-live]:not([aria-live="off"])',
      ),
    ].some((el) => {
      const content = (el.textContent ?? "").trim();
      return (
        content.includes(text) && !el.contains(h1 ?? null) && content.length <= text.length + 40
      );
    });
  }, heading);
}

test("D2（EA-20）/join 的结果出现时读屏能知道：live 区域播报，或焦点移到结果标题", async ({
  page,
  request,
  baseURL,
}) => {
  // PO：确认页、已经是成员、两种拒绝页、加入成功、链接无效、没有找到邀请链接出现时，读屏要能知道。
  // EA-20 的做法：焦点移到结果标题（h1，tabIndex=-1）。
  test.setTimeout(180_000);
  const check = async (heading: string) => {
    await expect(firstHeading(page)).toHaveText(heading);
    // 软断言：一个状态没播报不挡住后面的状态，失败报告里能看到全部七种。
    await expect
      .configure({ soft: true })
      .poll(() => announced(page, heading), { message: heading, timeout: 3_000 })
      .toBe(true);
  };
  // 确认页 → 加入成功
  const t1 = await namedTeam(request, "d2a");
  await signInToRecord(page, await createUser(request, "d2u1"));
  await page.goto(linkFor(baseURL!, t1.token));
  await check(`加入“${t1.teamName}”？`);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await check(`已加入“${t1.teamName}”`);
  // 已经是成员
  await switchUser(page, t1.admin);
  await page.goto(linkFor(baseURL!, t1.token));
  await check(`你已经在“${t1.teamName}”里了`);
  // 拒绝：所在团队还有其他成员
  const t2 = await namedTeam(request, "d2b");
  const { admin: boss } = await teamWithMember(request, "E2E D2 其他成员");
  await switchUser(page, boss);
  await page.goto(linkFor(baseURL!, t2.token));
  await check(`还不能加入“${t2.teamName}”`);
  // 拒绝：个人团队里有客户
  const withData = await createUser(request, "d2u2");
  await addCustomer(request, withData);
  await switchUser(page, withData);
  await page.goto(linkFor(baseURL!, t2.token));
  await check(`还不能加入“${t2.teamName}”`);
  // 链接无效
  await page.goto("/record");
  await page.goto(`/join#t=${"Q".repeat(43)}`);
  await check("这个邀请链接用不了");
  // 没有找到邀请链接
  await page.goto("/record");
  await page.goto("/join");
  await check("没有找到邀请链接");
});

/*
 * D4（EA-20）：正在加入 A 时同一标签页打开 B。B 先等 A 有结果，用浮动提示条告诉用户 A 的结果
 * （Designer 2026-12-23 定的文案），再显示 B 自己的页面；任何情况下都不经点击加入 B（架构师条件 4）。
 * N2：A 成功和 A 失败两种都断言“打开 B 之后能看到 A 的结果（至少 A 的团队名）”。
 */
for (const outcome of ["joined", "refused"] as const) {
  test(`D4（EA-20）正在加入 A 时同一标签页打开 B：先告诉用户 A 的结果（A ${outcome}）`, async ({
    page,
    request,
    baseURL,
  }) => {
    const a = await namedTeam(request, `d4a${outcome.slice(0, 1)}`);
    const b = await namedTeam(request, `d4b${outcome.slice(0, 1)}`);
    const user = await createUser(request, `d4u${outcome.slice(0, 1)}`);
    await signInToRecord(page, user);
    await page.goto(linkFor(baseURL!, a.token));
    await expect(confirmHeading(page, a.teamName)).toBeVisible();
    // 确认页之后个人团队里有了客户 → 点“加入”时服务器拒绝 A（409 HAS_CUSTOMER_DATA）。
    if (outcome === "refused") await addCustomer(request, user);
    const accepted: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/api/v1/invites/accept")) accepted.push(r.postData() ?? "");
    });
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    await page.route("**/api/v1/invites/accept", async (route) => {
      const res = await route.fetch(); // A 已在服务器上处理
      await gate;
      await route.fulfill({ response: res }).catch(() => {});
    });
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await expect(page.getByRole("button", { name: "正在加入" })).toBeVisible();
    await sameTabOpen(page, baseURL!, b.token);
    await expect(page.getByText("正在核对邀请链接…")).toBeVisible();
    release();
    const toast =
      outcome === "joined"
        ? page.getByText(`你已加入“${a.teamName}”。`)
        : page.getByRole("status").filter({ hasText: `没有加入“${a.teamName}”。` });
    await expect(toast).toBeVisible();
    // B 的页面照常出来（确认页或拒绝页），等用户点；不自动接受 B。
    await expect(firstHeading(page)).toContainText(b.teamName);
    await page.waitForTimeout(500);
    expect(accepted).toHaveLength(1);
    expect(accepted[0]).toContain(a.token);
    expect(accepted.join()).not.toContain(b.token);
    if (outcome === "refused") {
      await page.getByRole("button", { name: "知道了" }).click();
      await expect(toast).toHaveCount(0);
    }
  });
}

/*
 * QA EA-QA-19 F1（EA-20 D4，架构师 2026-12-23 的结果表）：接受在服务器上成功、回应丢失（502），
 * 自动核对之前管理员重新生成了链接，旧令牌失效。预览说不了话，按加入前后的团队 id 判断 → 已加入，
 * 不能说“没有加入”。另一个用例：团队也读不到 → 没能确认（15-07）。
 */
for (const withB of [false, true]) {
  test(`F1（EA-20）接受已成功、回应丢失、链接已被重新生成 → 已加入 A${withB ? "（同时打开了 B）" : ""}`, async ({
    page,
    request,
    baseURL,
  }) => {
    const a = await namedTeam(request, `f1a${withB ? "b" : ""}`);
    const b = withB ? await namedTeam(request, "f1b") : null;
    const user = await createUser(request, `f1u${withB ? "b" : ""}`);
    await signInToRecord(page, user);
    // 等确认页的团队读取完成（“加入之前的团队”），再点加入；还没读到就点，按规则只能说“没能确认”。
    const teamRead = page.waitForResponse(
      (r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/v1/team",
    );
    await page.goto(linkFor(baseURL!, a.token));
    await expect(confirmHeading(page, a.teamName)).toBeVisible();
    await teamRead;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    await page.route("**/api/v1/invites/accept", async (route) => {
      expect((await route.fetch()).status()).toBe(200); // 服务器真的加入了
      await newInvite(request, a.admin); // 管理员重新生成了链接：旧令牌失效
      await gate;
      await route.fulfill(lost(502)); // 回应丢了
    });
    await page.getByRole("button", { name: "加入", exact: true }).click();
    if (b) {
      await sameTabOpen(page, baseURL!, b.token);
      await expect(page.getByText("正在核对邀请链接…")).toBeVisible();
    }
    release();
    if (b) {
      await expect(page.getByText(`你已加入“${a.teamName}”。`)).toBeVisible();
      await expect(firstHeading(page)).toContainText(b.teamName);
    } else {
      await expect(page.getByRole("heading", { name: `已加入“${a.teamName}”` })).toBeVisible();
    }
    await expect(page.getByText(/没有加入“/)).toHaveCount(0);
    expect((await me(request, user)).team.name).toBe(a.teamName);
  });
}

test("F1 竞态（EA-20，架构师）：确认页的团队读取挂着时就点了加入；读取在接受落地后才返回新团队 → 没能确认，不说没加入", async ({
  page,
  request,
  baseURL,
}) => {
  const a = await namedTeam(request, "f1r");
  const user = await createUser(request, "f1ur");
  await signInToRecord(page, user);
  // 挂住确认页的团队读取，等接受在服务器上落地之后才放行（那时读到的已经是团队 A）。
  let releaseRead: () => void = () => {};
  const readGate = new Promise<void>((r) => (releaseRead = r));
  await page.route("**/api/v1/team", async (route) => {
    await readGate;
    await route.continue().catch(() => {});
  });
  await page.goto(linkFor(baseURL!, a.token));
  await expect(confirmHeading(page, a.teamName)).toBeVisible();
  await page.route("**/api/v1/invites/accept", async (route) => {
    expect((await route.fetch()).status()).toBe(200); // 接受落地
    releaseRead(); // 挂着的读取现在回来，读到团队 A
    await page.waitForTimeout(500);
    await newInvite(request, a.admin); // 旧链接失效，预览说不了话
    await route.fulfill(lost(502)); // 回应丢了
  });
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByText("没能确认是否加入成功")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/没有加入“|没加入成功/)).toHaveCount(0);
  expect((await me(request, user)).team.name).toBe(a.teamName);
});

test("F1（EA-20）接受结果不明确、链接已失效、当前团队也读不到 → 没能确认，不说没加入", async ({
  page,
  request,
  baseURL,
}) => {
  const a = await namedTeam(request, "f1c");
  const user = await createUser(request, "f1uc");
  await signInToRecord(page, user);
  await page.goto(linkFor(baseURL!, a.token));
  await expect(confirmHeading(page, a.teamName)).toBeVisible();
  await page.route("**/api/v1/invites/accept", async (route) => {
    await route.fetch();
    await newInvite(request, a.admin);
    await page.route("**/api/v1/team", (r) => r.abort("internetdisconnected"));
    await route.fulfill(lost(502));
  });
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByText("没能确认是否加入成功")).toBeVisible();
  await expect(page.getByRole("button", { name: "重新确认" })).toBeVisible();
  await expect(page.getByText(/没有加入“|没加入成功/)).toHaveCount(0);
});

test("D5（EA-20）重试移除得到 404、读取成员列表也失败：告诉用户列表没刷新，并能再读一次", async ({
  page,
  request,
}) => {
  // PO 决定：要告诉用户列表没有刷新，并且能再读一次。Designer 2026-12-23 定的写法：黄色横幅
  // “成员列表可能不是最新的”，动作“重新读取”。N6：按横幅标题找，不按“不含已移除”找；
  // N4：按钮名字精确匹配“重新读取”，并断言点它不会再发 DELETE。
  const { member } = await failedRemovalThenRemovedElsewhere(page, request, "D5");
  await page.route("**/api/v1/team/members", (route) =>
    route.request().method() === "GET" ? route.abort("internetdisconnected") : route.fallback(),
  );
  await page.getByRole("button", { name: "再移除一次" }).click();
  await expect(page.locator("main [role=status]").filter({ hasText: "已移除" })).toBeVisible();
  const notice = page
    .locator("main")
    .getByRole("status")
    .filter({ hasText: "成员列表可能不是最新的" });
  await expect(notice).toBeVisible();
  const reload = notice.getByRole("button", { name: "重新读取", exact: true });
  await expect(reload).toBeVisible();
  await page.unrouteAll({ behavior: "ignoreErrors" });
  const deletes: string[] = [];
  page.on("request", (r) => {
    if (r.method() === "DELETE") deletes.push(r.url());
  });
  const read = page.waitForRequest(
    (r) => r.method() === "GET" && new URL(r.url()).pathname === "/api/v1/team/members",
  );
  await reload.click();
  await read;
  await expect(memberRow(page, member)).toHaveCount(0);
  await expect(notice).toHaveCount(0);
  expect(deletes).toEqual([]);
});

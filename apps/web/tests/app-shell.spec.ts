import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page, type Route } from "@playwright/test";
import path from "node:path";

/*
 * 已登录外壳（EA-16）的浏览器测试，必须用 playwright.shell.config.ts 运行：
 *   npx playwright test -c playwright.shell.config.ts
 * 加 SHELL_SCREENSHOTS=1 时把 360×640、390×844 的截图写到 docs/ux/screenshots/ea-16/，给 Designer 做视觉验收。
 *
 * 网络全部是替身：/api/v1 和 /auth/v1 在浏览器里拦截，登录会话直接写进 localStorage。
 * 所以这里验证的是外壳的布局、导航、当前展会规则和跳转，不验证真实后端（那部分见 auth-workspace.spec.ts）。
 * 时间固定在 2026-03-12 10:00（柏林），让“第 2 天”和自动选择展会的结果可重复。
 */

const NOW = new Date("2026-03-12T09:00:00Z");
const USER_ID = "7d1c0e4a-1111-4a2b-8c3d-000000000001";
const FRANKFURT = "e1a0c0de-0000-4000-8000-00000000000a";
const PARIS = "e1a0c0de-0000-4000-8000-00000000000b";
const LEAD_ID = "1ead0000-0000-4000-8000-000000000001";
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-16");
const VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
];

type Exhibition = {
  id: string;
  name: string;
  timezone: string;
  start_date: string | null;
  end_date: string | null;
  default_owner_name: string | null;
  can_edit: boolean;
};

function exhibition(id: string, name: string, timezone: string, start: string, end: string) {
  return {
    id,
    name,
    timezone,
    start_date: start,
    end_date: end,
    default_owner_name: null,
    team_id: "7ea70000-0000-4000-8000-000000000001",
    created_by: USER_ID,
    created_at: "2026-02-01T08:00:00Z",
    updated_at: "2026-02-01T08:00:00Z",
    can_edit: true,
  };
}

/** 替身后端的状态；每个测试一份，记录收到的写请求供断言。 */
function backend(options: { exhibitions?: Exhibition[]; last?: string | null } = {}) {
  const state = {
    exhibitions: options.exhibitions ?? [
      exhibition(PARIS, "巴黎秋季采购展", "Europe/Paris", "2026-09-12", "2026-09-15"),
      exhibition(FRANKFURT, "法兰克福春季家居展", "Europe/Berlin", "2026-03-11", "2026-03-14"),
    ],
    last: options.last === undefined ? PARIS : options.last,
    profilePatches: [] as unknown[],
    created: [] as unknown[],
    /** EA-03b：预览和接受依次返回的回应（"abort" 表示没有回应）；requests 记下所有请求地址。 */
    previews: [] as ({ status: number; body: unknown } | "abort")[],
    accepts: [] as ({ status: number; body: unknown } | "abort")[],
    requests: [] as string[],
    /** EA-20：团队设置（GET/PATCH /team）、角色、保存请求体和按顺序返回的特殊回应。 */
    role: "admin" as "admin" | "member",
    team: {
      id: "7ea70000-0000-4000-8000-000000000001",
      name: "Lena 的团队",
      company_name: "",
      company_background: "出口棉布袋，主要做欧洲超市的环保购物袋。",
      product_glossary: "棉布袋（cotton tote bag）、FOB 宁波",
      updated_at: "2026-02-01T08:00:00Z",
    },
    teamPatches: [] as Record<string, unknown>[],
    teamReplies: [] as ({ status: number; body: unknown } | "abort")[],
    /** POST /sync/receipts 依次的回应；没有排队时回答“都已处理”。 */
    receiptReplies: [] as ({ status: number; body: unknown } | "abort")[],
    /** GET /team/members 依次的特殊回应（"abort" 表示没有回应）；没有排队时返回正常列表。 */
    memberReplies: [] as ({ status: number; body: unknown } | "abort")[],
  };
  return state;
}

function fakeJwt(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400;
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: USER_ID, exp, role: "authenticated" })}.sig`;
}

async function stub(page: Page, state: ReturnType<typeof backend>, signedIn = true) {
  await page.clock.setFixedTime(NOW);
  if (signedIn) {
    const token = fakeJwt();
    const session = {
      access_token: token,
      refresh_token: "shell-refresh",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400,
      user: {
        id: USER_ID,
        aud: "authenticated",
        role: "authenticated",
        email: "lena@example.test",
      },
    };
    await page.addInitScript((value) => {
      // 登录会话的存储键：supabase.ts 里固定的 AUTH_STORAGE_KEY（ea-auth-session）。
      if (!sessionStorage.getItem("shell-signed-out"))
        localStorage.setItem("ea-auth-session", value);
    }, JSON.stringify(session));
  }
  await page.route("http://127.0.0.1:54399/auth/v1/**", (route) =>
    route.fulfill({ status: route.request().method() === "POST" ? 204 : 200, body: "" }),
  );
  await page.route("**/api/v1/**", (route) => answer(route, state));
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

async function answer(route: Route, state: ReturnType<typeof backend>) {
  const request = route.request();
  const url = new URL(request.url());
  const p = url.pathname.replace("/api/v1", "");
  const method = request.method();
  state.requests.push(request.url());
  if (p === "/invites/preview" || p === "/invites/accept") {
    const next = (p === "/invites/preview" ? state.previews : state.accepts).shift();
    if (!next) return json(route, { error: { code: "NOT_STUBBED", message: p } }, 500);
    if (next === "abort") return route.abort("failed");
    return json(route, next.body, next.status);
  }
  // EA-07 待处理和 EA-17 首页三个数字：空的待处理。
  if (p === "/me/pending")
    return json(route, {
      retry: [],
      review: [],
      confirm: [],
      processing: [],
      notes_count: 0,
      needs_action: 0,
      exhibition_timezone: "Europe/Berlin",
    });
  if (/^\/exhibitions\/[^/]+\/summary$/.test(p))
    return json(route, {
      recorded_today: 0,
      needs_action: 0,
      confirmed: 0,
      exhibition_timezone: "Europe/Berlin",
    });
  if (p === "/me")
    return json(route, {
      user_id: USER_ID,
      display_name: "Lena",
      role: state.role,
      membership_epoch: "5e5e0000-0000-4000-8000-000000000001",
      team: {
        id: "7ea70000-0000-4000-8000-000000000001",
        name: "Lena 的团队",
        company_name: "",
        company_background: "",
        product_glossary: "",
        updated_at: "2026-02-01T08:00:00Z",
        can_edit: true,
      },
    });
  if (p === "/profile") {
    if (method === "PATCH") {
      const body = request.postDataJSON();
      state.profilePatches.push(body);
      if ("last_exhibition_id" in body) state.last = body.last_exhibition_id;
    }
    return json(route, {
      name: "Lena",
      email_signature: "",
      company_background: "出口棉布袋",
      product_glossary: "",
      last_exhibition_id: state.last,
      can_edit_team_settings: true,
    });
  }
  if (p === "/exhibitions" && method === "GET")
    return json(route, { items: state.exhibitions, next_offset: null });
  if (p === "/exhibitions" && method === "POST") {
    const body = request.postDataJSON();
    state.created.push(body);
    const row = exhibition(
      "e1a0c0de-0000-4000-8000-0000000000cc",
      body.name,
      body.timezone,
      body.start_date,
      body.end_date,
    );
    state.exhibitions = [row, ...state.exhibitions];
    return json(route, row, 201);
  }
  const one = p.match(/^\/exhibitions\/([^/]+)$/);
  if (one) {
    const row = state.exhibitions.find((item) => item.id === one[1]);
    if (!row) return json(route, { error: { code: "NOT_FOUND", message: "展会不存在。" } }, 404);
    if (method === "PATCH") Object.assign(row, request.postDataJSON());
    return json(route, row);
  }
  if (/^\/exhibitions\/[^/]+\/leads$/.test(p))
    return json(route, {
      items: [lead()],
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 0 },
      filter: url.searchParams.get("filter") ?? "all",
      q: url.searchParams.get("q"),
    });
  if (/^\/exhibitions\/[^/]+\/export\/summary$/.test(p))
    return json(route, { exportable: 18, unconfirmed: 5 });
  if (/^\/exhibitions\/[^/]+\/conversation$/.test(p))
    return json(route, { id: "c0000000-0000-4000-8000-000000000001", messages: [] });
  if (p === `/leads/${LEAD_ID}`) return json(route, lead());
  if (p === "/team") {
    if (method === "PATCH") {
      const body = request.postDataJSON();
      state.teamPatches.push(body);
      const next = state.teamReplies.shift();
      if (next === "abort") return route.abort("failed");
      if (next) return json(route, next.body, next.status);
      const changes = { ...body };
      delete changes.request_id;
      Object.assign(state.team, changes, { updated_at: "2026-03-12T09:00:00Z" });
    }
    return json(route, { ...state.team, can_edit: state.role === "admin" });
  }
  if (p === "/sync/receipts") {
    const next = state.receiptReplies.shift();
    if (next === "abort") return route.abort("failed");
    if (next) return json(route, next.body, next.status);
    return json(route, { accepted: request.postDataJSON().client_ids });
  }
  if (p === "/team/members" && method === "GET" && state.memberReplies.length) {
    const next = state.memberReplies.shift()!;
    if (next === "abort") return route.abort("failed");
    return json(route, next.body, next.status);
  }
  if (p === "/team/members")
    return json(route, {
      can_manage: true,
      admin_count: 1,
      items: [
        {
          user_id: USER_ID,
          display_name: "Lena",
          role: "admin",
          is_me: true,
          customer_count: 3,
          can_promote: false,
          can_demote: false,
          can_remove: false,
        },
        {
          user_id: "7d1c0e4a-1111-4a2b-8c3d-000000000002",
          display_name: "Marco",
          role: "member",
          is_me: false,
          customer_count: 1,
          can_promote: true,
          can_demote: false,
          can_remove: true,
        },
      ],
    });
  if (p === "/team/invite") return json(route, { active: false, expires_at: null });
  return json(route, { error: { code: "NOT_STUBBED", message: `未替身：${method} ${p}` } }, 500);
}

function lead() {
  return {
    id: LEAD_ID,
    exhibition_id: FRANKFURT,
    exhibition_name: "法兰克福春季家居展",
    conversation_id: "c0000000-0000-4000-8000-000000000002",
    version: 1,
    confirmed_data: null,
    has_draft: false,
    recorder_name: "Lena",
    first_captured_at: "2026-03-12T09:14:00Z",
    first_captured_at_corrected: false,
    exhibition_timezone: "Europe/Berlin",
    can_delete: true,
    draft: null,
    messages: [
      {
        id: "m0000000-0000-4000-8000-000000000001",
        client_message_id: "m0000000-0000-4000-8000-000000000002",
        content: "客户对棉布袋感兴趣，要报价。",
        recorded_at: "2026-03-12T09:14:00Z",
        captured_at: "2026-03-12T09:14:00Z",
        captured_at_corrected: false,
        created_by_name: "Lena",
        sequence: 1,
      },
    ],
    older_messages_before: null,
    processing: {
      state: "idle",
      count: 0,
      run_id: null,
      error_code: null,
      failure_kind: null,
      has_pending_draft: false,
    },
  };
}

/** SHELL_SCREENSHOTS=1 时按两个视口各截一张（首屏，2 倍像素）。 */
async function shoot(page: Page, name: string, prepare?: () => Promise<void>) {
  if (process.env.SHELL_SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await prepare?.();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-${viewport.width}x${viewport.height}.png` });
  }
  if (original) await page.setViewportSize(original);
}

async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

/** sticky 贴底的条件：底部栏是容器最后一个子元素，祖先没有 overflow:hidden，内容短时落在视口最底部。 */
async function expectBottomBar(page: Page, locator: ReturnType<Page["locator"]>) {
  const facts = await locator.evaluate((bar) => {
    const ancestors: string[] = [];
    for (let node = bar.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if ([style.overflow, style.overflowX, style.overflowY].includes("hidden"))
        ancestors.push(node.tagName);
    }
    const rect = bar.getBoundingClientRect();
    return {
      last: bar.parentElement?.lastElementChild === bar,
      parentClass: bar.parentElement?.className ?? "",
      hiddenAncestors: ancestors,
      bottom: Math.round(rect.bottom),
      viewport: innerHeight,
    };
  });
  expect(facts.last).toBe(true);
  expect(facts.parentClass).toContain("min-h-dvh");
  expect(facts.hiddenAncestors).toEqual([]);
  expect(facts.bottom).toBe(facts.viewport);
}

test.use({ deviceScaleFactor: 2, hasTouch: true, viewport: { width: 390, height: 844 } });

test("未登录：介绍页去掉“语音录入即将提供”，登录后才能进入外壳", async ({ page }) => {
  await stub(page, backend(), false);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("记住每一次交流");
  await expect(page.getByText("语音录入即将提供")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "登录" }).first()).toBeVisible();
  await noHorizontalOverflow(page);
  await shoot(page, "01-intro-signed-out");
  await page.goto("/record");
  await expect(page).toHaveURL(/\/login\?next=%2Frecord$/);
});

test("已登录打开首页：介绍页一刻都不出现，直接到记录页", async ({ page }) => {
  await stub(page, backend());
  // 页面一开始就记录：介绍页的标题或“登录/注册账号”按钮是否曾经出现在 DOM 里（QA EA-QA-10：曾闪现约 200ms）。
  await page.addInitScript(() => {
    // innerText 只算渲染出来的文字（不含 <script> 里的 RSC 数据，那里本来就带着介绍页内容）。
    const seen = () =>
      document.body?.innerText?.includes("记住每一次交流") ||
      document.body?.innerText?.includes("注册账号");
    new MutationObserver(() => {
      if (seen()) (window as unknown as { introSeen: boolean }).introSeen = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
  await page.goto("/");
  await expect(page).toHaveURL(/\/record$/);
  expect(
    await page.evaluate(() => (window as unknown as { introSeen?: boolean }).introSeen),
  ).not.toBe(true);
});

test("多个展会同时在展期内、最近打开的不在其中：不猜，顶部条显示选择展会", async ({ page }) => {
  const state = backend({
    exhibitions: [
      exhibition(PARIS, "巴黎秋季采购展", "Europe/Paris", "2026-03-10", "2026-03-15"),
      exhibition(FRANKFURT, "法兰克福春季家居展", "Europe/Berlin", "2026-03-11", "2026-03-14"),
    ],
    last: null,
  });
  await stub(page, state);
  await page.goto("/leads");
  const top = page.getByRole("button", { name: "还没有当前展会 点这里选择展会" });
  await expect(top).toBeVisible();
  // 正文和顶部条一致：先选一个展会，主按钮选择、次按钮新建（Designer F1）。
  await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
  await expect(page.getByRole("link", { name: "新建展会" })).toBeVisible();
  await shoot(page, "14-rule3-several-in-date-leads");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "记录" })
    .click();
  await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
  await shoot(page, "14-rule3-several-in-date-record");
  expect(state.profilePatches).toEqual([]);
  await page.getByRole("button", { name: "选择展会", exact: true }).click();
  const sheet = page.getByRole("dialog", { name: "选择展会" });
  // 排序：展期内的在前，开始日期早的在前（巴黎 3-10 早于法兰克福 3-11）。
  await expect(sheet.getByRole("listitem").first()).toContainText("巴黎秋季采购展");
  await shoot(page, "15-select-sheet-no-current");
  await sheet.getByRole("button", { name: /巴黎/ }).click();
  await expect(page.getByRole("button", { name: /^当前展会：巴黎秋季采购展/ })).toBeVisible();
  expect(state.profilePatches).toEqual([{ last_exhibition_id: PARIS }]);
});

test("从没打开过展会、也没有展会在展期内：显示选择展会，不自动选最新创建的", async ({ page }) => {
  const state = backend({ last: null });
  await stub(page, state);
  await page.clock.setFixedTime(new Date("2026-06-01T09:00:00Z"));
  await page.goto("/record");
  await expect(page.getByRole("button", { name: "还没有当前展会 点这里选择展会" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
  await expect(page.getByText("先建一个展会")).toHaveCount(0);
  await shoot(page, "16-rule5-never-opened-record");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "客户" })
    .click();
  // 记录页和客户页标题相同：等“客户”成为当前导航项再截图，避免截到还没切换的记录页。
  await expect(
    page.getByRole("navigation", { name: "主导航" }).getByRole("link", { name: "客户" }),
  ).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
  await shoot(page, "16-rule5-never-opened-leads");
  expect(state.profilePatches).toEqual([]);
});

test("已登录打开首页直接到记录页；展期内自动选中当天的展会并写回服务器", async ({ page }) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/");
  await expect(page).toHaveURL(/\/record$/);
  const top = page.getByRole("button", { name: /当前展会：法兰克福春季家居展/ });
  await expect(top).toContainText("第 2 天");
  await expect.poll(() => state.profilePatches).toEqual([{ last_exhibition_id: FRANKFURT }]);
  await expect(page.getByRole("status").filter({ hasText: "已全部上传" })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "主导航" });
  await expect(nav.getByRole("link", { name: "记录" })).toHaveAttribute("aria-current", "page");
  // EA-17 记录首页：“说一位客户”大按钮和“打字记录”；没配置名片识别时没有“拍名片”（EA-09）。
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  await expectBottomBar(page, nav);
  await noHorizontalOverflow(page);
  const axe = await new AxeBuilder({ page }).include("header").include("nav").analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await shoot(page, "02-record");

  await nav.getByRole("link", { name: "待处理" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(nav.getByRole("link", { name: "待处理" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "都处理完了" })).toBeVisible();
  await expectBottomBar(page, nav);
  await shoot(page, "03-inbox");

  await nav.getByRole("link", { name: "客户" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("region", { name: "客户列表" })).toBeVisible();
  await noHorizontalOverflow(page);
  await shoot(page, "04-leads");

  await nav.getByRole("link", { name: "我的" }).click();
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByText("Lena 的团队 · 管理员")).toBeVisible();
  // EA-20：入口顺序按 states.md §0；公司背景与术语是入口，不再是页面里的表单。
  await expect(page.getByRole("navigation", { name: "我的设置" }).getByRole("link")).toHaveText([
    /^我的展会/,
    /^当前展会设置/,
    /^团队成员/,
    /^公司背景与术语/,
    /^发件人资料还差 2 项/,
  ]);
  await expect(page.getByLabel("公司介绍")).toHaveCount(0);
  const meAxe = await new AxeBuilder({ page }).include("main").include("header").analyze();
  expect(meAxe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await shoot(page, "05-me");
});

test("顶部条切换展会：先写回服务器再更新界面", async ({ page }) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.goto("/leads");
  await page.getByRole("button", { name: /当前展会：法兰克福春季家居展/ }).click();
  const sheet = page.getByRole("dialog", { name: "切换展会" });
  await expect(sheet.getByRole("button", { name: /法兰克福春季家居展/ })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await shoot(page, "06-switcher");
  await sheet.getByRole("button", { name: /巴黎秋季采购展/ }).click();
  await expect(sheet).toBeHidden();
  await expect(page.getByRole("button", { name: /当前展会：巴黎秋季采购展/ })).toContainText(
    "9月12日开始",
  );
  expect(state.profilePatches).toEqual([{ last_exhibition_id: PARIS }]);
});

test("我的展会：列表在前、新建是按钮；新建页带操作栏、不显示底部导航", async ({ page }) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.goto("/me/exhibitions");
  const list = page.getByRole("list", { name: "展会列表" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByText("当前")).toHaveCount(1);
  await noHorizontalOverflow(page);
  await shoot(page, "07-my-exhibitions");

  await page.getByRole("link", { name: "新建展会" }).click();
  await expect(page).toHaveURL(/\/me\/exhibitions\/new$/);
  await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  const bar = page.getByRole("region", { name: "新建展会操作" });
  await expectBottomBar(page, bar);
  const axe = await new AxeBuilder({ page }).include("main").include("section").analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await shoot(page, "08-new-exhibition");

  await page.getByLabel("展会名称").fill("米兰设计周");
  await page.getByLabel("开始日期").fill("2026-04-20");
  await page.getByLabel("展会时区").fill("Europe/Rome");
  await bar.getByRole("button", { name: "创建展会" }).click();
  await expect(page).toHaveURL(/\/record$/);
  await expect(page.getByRole("button", { name: /当前展会：米兰设计周/ })).toBeVisible();
  // EA-22：新建展会的请求体带前端生成的展会 id（同时是提交编号），必须是合法的 UUID。
  expect(state.created).toHaveLength(1);
  const { id: createdId, ...createdFields } = state.created[0] as Record<string, unknown>;
  expect(createdId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  expect([createdFields]).toEqual([
    {
      name: "米兰设计周",
      timezone: "Europe/Rome",
      start_date: "2026-04-20",
      end_date: null,
      default_owner_name: null,
    },
  ]);
});

test("展会设置页：带操作栏，保存后提示", async ({ page }) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.goto(`/me/exhibitions/${FRANKFURT}`);
  await expect(page.getByLabel("展会名称")).toHaveValue("法兰克福春季家居展");
  await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  await expectBottomBar(page, page.getByRole("region", { name: "展会设置操作" }));
  await page.getByLabel("默认负责人").fill("Marie");
  await page.getByRole("button", { name: "保存设置" }).click();
  await expect(page.getByRole("status").filter({ hasText: "展会设置已保存" })).toBeVisible();
  await shoot(page, "09-exhibition-settings");
});

test("旧链接：/exhibitions/[id] 设为当前展会后跳到客户；/exhibitions 跳到我的展会", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.goto(`/exhibitions/${PARIS}`);
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("button", { name: /当前展会：巴黎秋季采购展/ })).toBeVisible();
  expect(state.profilePatches).toContainEqual({ last_exhibition_id: PARIS });
  await page.goto(`/exhibitions/${FRANKFURT}/notes`);
  await expect(page).toHaveURL(/\/record$/);
  await page.goto("/exhibitions");
  await expect(page).toHaveURL(/\/me\/exhibitions$/);
  await page.goto("/exhibitions/e1a0c0de-0000-4000-8000-0000000000ff");
  await expect(page.getByRole("heading", { name: "打不开这个展会" })).toBeVisible();
});

test("没有展会时，记录页提示先建展会；顶部条整条可点，去新建展会", async ({ page }) => {
  await stub(page, backend({ exhibitions: [], last: null }));
  await page.goto("/record");
  await expect(page.getByRole("heading", { name: "先建一个展会" })).toBeVisible();
  const top = page.getByRole("button", { name: "还没有当前展会 点这里新建展会" });
  await expect(top).toBeVisible();
  await expect(page.getByRole("button", { name: "选择展会", exact: true })).toHaveCount(0);
  await shoot(page, "10-no-exhibition");
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "客户" })
    .click();
  await expect(page.getByRole("heading", { name: "先建一个展会" })).toBeVisible();
  await shoot(page, "10-no-exhibition-leads");
  await top.click();
  await expect(page).toHaveURL(/\/me\/exhibitions\/new$/);
});

test("有展会但没有当前展会时，顶部条提示选择并打开切换面板", async ({ page }) => {
  // 上次打开的展会已经读不到（404），又没有展期内的展会：没有当前展会，但列表不空。
  await stub(page, backend({ last: "e1a0c0de-0000-4000-8000-0000000000ff" }));
  await page.clock.setFixedTime(new Date("2026-06-01T09:00:00Z"));
  await page.goto("/leads");
  const top = page.getByRole("button", { name: "还没有当前展会 点这里选择展会" });
  await expect(top).toBeVisible();
  await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
  await shoot(page, "12-no-current-with-exhibitions");
  await top.click();
  await expect(page.getByRole("dialog", { name: "选择展会" })).toBeVisible();
});

test("读取失败时顶部条说“没有读取到展会”，不可点，页面只显示错误", async ({ page }) => {
  await stub(page, backend());
  await page.route("**/api/v1/me", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  );
  await page.goto("/record");
  await expect(page.getByRole("banner")).toContainText("没有读取到展会");
  await expect(page.getByRole("banner")).not.toContainText("还没有当前展会");
  // 展会这一栏不可点（同步胶囊仍可以点开，看手机上的内容）。
  await expect(
    page.getByRole("banner").getByRole("button", { name: /当前展会|还没有当前展会/ }),
  ).toHaveCount(0);
  await expect(page.getByRole("button", { name: "重新读取" })).toBeVisible();
  await expect(page.getByText("正在读取")).toHaveCount(0);
  await shoot(page, "13-load-failed");
});

test("客户详情：没有姓名公司时标题为“未命名客户”加展会当地时间，不显示底部导航", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.goto(`/leads/${LEAD_ID}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("未命名客户 · 03-12 10:14");
  await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "客户列表" })).toHaveAttribute("href", "/leads");
  await shoot(page, "11-lead-detail");
});

test("退出登录回到登录页", async ({ page }) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.goto("/me");
  await page.evaluate(() => sessionStorage.setItem("shell-signed-out", "1"));
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page).toHaveURL(/\/login$/);
});

const FOCUS_VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 360, height: 560 },
  { width: 390, height: 844 },
  { width: 640, height: 360 }, // 手机横屏
];

const FOCUS_PAGES = [
  "/record",
  "/inbox",
  "/leads",
  "/me",
  "/me/exhibitions",
  "/me/exhibitions/new",
  `/me/exhibitions/${FRANKFURT}`,
  `/leads/${LEAD_ID}`,
];

/**
 * 用 Tab 走完页面正文里的每一个可聚焦控件，每停一次检查：控件完整露出在顶部栏和底部栏之间；
 * 只有控件本身比两条栏之间的空间还高时，才只要求上沿露出（QA EA-QA-10、Designer M3、tokens.md §7.6 第 8 点）。
 * 栏取 AppPage 容器（main 的父元素）的第一个和最后一个子元素；栏里的控件本身总是可见，不检查。
 */
async function tabThroughPage(page: Page): Promise<string[]> {
  const total = await page
    .locator("main :is(a[href], button, input, select, textarea, summary):not([disabled]):visible")
    .count();
  if (!total) return [];
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    (document.activeElement as HTMLElement | null)?.blur();
  });
  const problems: string[] = [];
  let seen = 0;
  for (let step = 0; step < total + 40 && seen < total; step++) {
    await page.keyboard.press("Tab");
    // 外壳在下一帧修正滚动位置，等两帧再量。
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const info = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      const main = document.querySelector("main");
      if (!element || !main || !main.contains(element)) return null;
      const header = main.previousElementSibling;
      const footer = main.nextElementSibling;
      const top = header ? header.getBoundingClientRect().bottom : 0;
      const bottom = footer ? footer.getBoundingClientRect().top : innerHeight;
      const rect = element.getBoundingClientRect();
      const tall = rect.height > bottom - top;
      const visible = tall
        ? rect.top >= top - 1 && rect.top < bottom
        : rect.top >= top - 1 && rect.bottom <= bottom + 1;
      const name = (
        element.getAttribute("aria-label") ||
        element.textContent ||
        element.getAttribute("name") ||
        element.tagName
      )
        .trim()
        .slice(0, 20);
      return {
        name,
        visible,
        shown: Math.round(Math.min(rect.bottom, bottom) - Math.max(rect.top, top)),
        height: Math.round(rect.height),
      };
    });
    if (!info) continue;
    seen++;
    if (!info.visible) problems.push(`“${info.name}” 露出 ${info.shown}/${info.height}px`);
  }
  expect(seen, "Tab 没有走到正文里的全部控件").toBe(total);
  return problems;
}

test("键盘焦点：每个外壳页面的每个控件，在四种视口下都完整露出在两条栏之间", async ({ page }) => {
  test.setTimeout(240_000);
  await stub(page, backend({ last: FRANKFURT }));
  const failures: string[] = [];
  for (const viewport of FOCUS_VIEWPORTS) {
    await page.setViewportSize(viewport);
    for (const url of FOCUS_PAGES) {
      await page.goto(url);
      await expect(page.locator("main").getByRole("heading").first()).toBeVisible();
      await page.waitForLoadState("networkidle");
      for (const problem of await tabThroughPage(page))
        failures.push(`${viewport.width}×${viewport.height} ${url} ${problem}`);
    }
  }
  expect(failures).toEqual([]);
});

test("团队成员（EA-03）在已登录外壳里：从“我的”进入，返回条回到我的，不显示底部导航", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.goto("/me");
  await page.getByRole("link", { name: "团队成员" }).click();
  await expect(page).toHaveURL(/\/team$/);
  await expect(page.getByRole("heading", { name: "团队成员", level: 1 })).toBeVisible();
  await expect(page.getByText("Marco")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "我的" })).toHaveAttribute("href", "/me");
  await noHorizontalOverflow(page);
  await shoot(page, "17-team-in-shell");
});

test("未登录打开 /join：不进外壳，登录、注册链接带 next=/join", async ({ page }) => {
  await stub(page, backend(), false);
  await page.goto("/join");
  await expect(page.getByRole("link", { name: /登录/ }).first()).toBeVisible();
  await expect(page.locator('a[href="/login?next=/join"]')).toHaveCount(1);
  await expect(page.locator('a[href="/register?next=/join"]')).toHaveCount(1);
  await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  await noHorizontalOverflow(page);
  // 内容短时整页不超过一屏：没有滚动条，页脚在第一屏内（Designer R1）。
  await page.setViewportSize({ width: 360, height: 640 });
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(
    true,
  );
  await expect(page.locator("footer.site-footer")).toBeInViewport();
  await shoot(page, "18-join-signed-out");
  await shoot(page, "18-join-signed-out-bottom", async () => {
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  });
});

const INVITE_TOKEN = "Q2x4bF9yZWFsX3Rva2VuX2V4YW1wbGVfb25seQ-_ab";
const canJoin = {
  status: 200,
  body: { team_name: "Nordwind 外贸", status: "can_join", deletes_current_team: false },
};

test("EA-03b：已登录打开邀请链接只核对、到确认页；不读 /me，令牌不进任何请求地址和 localStorage", async ({
  page,
}) => {
  const state = backend();
  state.previews.push(canJoin);
  await stub(page, state);
  await page.goto(`/join#t=${INVITE_TOKEN}`);
  await expect(page.getByRole("heading", { name: "加入“Nordwind 外贸”？" })).toBeVisible();
  await expect(page.getByText("当前账号：")).toBeVisible();
  // 两句版：新用户没有被建个人团队。
  await expect(page.getByText(/个人团队会被删除/)).toHaveCount(0);
  await expect(page.locator("header.site-header")).toHaveCount(0);
  expect(page.url()).not.toContain(INVITE_TOKEN);
  expect(state.requests.some((url) => url.endsWith("/api/v1/me"))).toBe(false);
  expect(state.requests.some((url) => url.includes(INVITE_TOKEN))).toBe(false);
  expect(state.requests.filter((url) => url.includes("/invites/accept"))).toHaveLength(0);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(
    INVITE_TOKEN,
  );
  await noHorizontalOverflow(page);
});

test("EA-03b：点“加入”没有回应 → 自动核对为已是成员 → 加入成功；不重新提交", async ({ page }) => {
  const state = backend();
  state.previews.push(canJoin, {
    status: 200,
    body: { team_name: "Nordwind 外贸", status: "already_member", deletes_current_team: false },
  });
  state.accepts.push("abort");
  await stub(page, state);
  await page.goto(`/join#t=${INVITE_TOKEN}`);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: "已加入“Nordwind 外贸”" })).toBeVisible();
  expect(state.requests.filter((url) => url.includes("/invites/accept"))).toHaveLength(1);
  expect(await page.evaluate(() => sessionStorage.getItem("pending-invite-token"))).toBeNull();
});

test("EA-03b：返回条“回到首页”清掉令牌、不发请求、没有提示条", async ({ page }) => {
  const state = backend({ last: FRANKFURT });
  state.previews.push(canJoin);
  await stub(page, state);
  await page.goto(`/join#t=${INVITE_TOKEN}`);
  await expect(page.getByRole("heading", { name: "加入“Nordwind 外贸”？" })).toBeVisible();
  const before = state.requests.filter((url) => url.includes("/invites/")).length;
  await page.getByRole("button", { name: /回到首页/ }).click();
  await expect(page).toHaveURL(/\/record$/);
  expect(state.requests.filter((url) => url.includes("/invites/")).length).toBe(before);
  expect(await page.evaluate(() => sessionStorage.getItem("pending-invite-token"))).toBeNull();
  await expect(page.getByText(/没有加入/)).toHaveCount(0);
});

test("EA-03b：“不加入”回到首页并显示提示条", async ({ page }) => {
  const state = backend({ last: FRANKFURT });
  state.previews.push(canJoin);
  await stub(page, state);
  await page.goto(`/join#t=${INVITE_TOKEN}`);
  await page.getByRole("button", { name: "不加入" }).click();
  await expect(page).toHaveURL(/\/record$/);
  await expect(
    page.getByText("没有加入“Nordwind 外贸”。链接在有效期内还可以再打开。"),
  ).toBeVisible();
  expect(state.requests.filter((url) => url.includes("/invites/accept"))).toHaveLength(0);
});

test("核对邀请链接返回 429：15-06 显示“太频繁了”，“再试一次”马上能点，再核对成功到确认页", async ({
  page,
}) => {
  const state = backend();
  state.previews.push(
    {
      status: 429,
      body: { error: { code: "RATE_LIMITED", message: "服务器的原文", retryable: true } },
    },
    canJoin,
  );
  await stub(page, state);
  await page.goto(`/join#t=${INVITE_TOKEN}`);
  await expect(page.getByRole("heading", { name: "太频繁了，没能核对邀请链接" })).toBeVisible();
  await expect(
    page.getByText("请过一会儿再试。邀请链接还保存在这一页。", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("服务器的原文")).toHaveCount(0);
  const retry = page.getByRole("button", { name: "再试一次", exact: true });
  await expect(retry).toBeEnabled();
  await noHorizontalOverflow(page);
  await shoot(page, "20-join-check-rate-limited");
  await retry.click();
  await expect(page.getByRole("heading", { name: "加入“Nordwind 外贸”？" })).toBeVisible();
  expect(state.requests.filter((url) => url.includes("/invites/preview"))).toHaveLength(2);
  expect(state.requests.filter((url) => url.includes("/invites/accept"))).toHaveLength(0);
});

for (const where of ["15-17", "14-04"] as const) {
  test(`EA-03b N1（${where}）：粘贴框出错后改对，真实点击一次“继续”就去核对`, async ({ page }) => {
    const state = backend();
    if (where === "14-04")
      state.previews.push({
        status: 404,
        body: { error: { code: "INVITE_INVALID", message: "x", retryable: false } },
      });
    state.previews.push(canJoin);
    await stub(page, state);
    await page.goto(where === "14-04" ? `/join#t=${INVITE_TOKEN}` : "/join");
    await expect(
      page.getByRole("heading", {
        name: where === "14-04" ? "这个邀请链接用不了" : "没有找到邀请链接",
      }),
    ).toBeVisible();
    const box = page.getByRole("textbox");
    await box.fill("hello");
    await page.getByRole("button", { name: "继续" }).click();
    await expect(page.getByText("这不是邀请链接，请粘贴完整的链接。")).toBeVisible();
    const before = state.requests.filter((url) => url.includes("/invites/preview")).length;
    await box.fill(`https://app.example.com/join#t=${INVITE_TOKEN}`);
    await expect(page.getByText("这不是邀请链接，请粘贴完整的链接。")).toHaveCount(0);
    // 真实的鼠标点击（按下时输入框失去焦点）：版面不能在这时跳动，一次就要生效。
    await page.getByRole("button", { name: "继续" }).click();
    await expect(page.getByRole("heading", { name: "加入“Nordwind 外贸”？" })).toBeVisible();
    expect(state.requests.filter((url) => url.includes("/invites/preview")).length).toBe(
      before + 1,
    );
  });
}

test("EA-03b D1：同一个标签页在“没有找到邀请链接”页上再打开邀请链接，读新令牌并核对", async ({
  page,
}) => {
  const state = backend();
  state.previews.push(canJoin);
  await stub(page, state);
  await page.goto("/join");
  await expect(page.getByRole("heading", { name: "没有找到邀请链接" })).toBeVisible();
  // 同一个标签页打开邀请链接：只改 # 后面，页面不重新加载。
  await page.evaluate((token) => {
    window.location.hash = `t=${token}`;
  }, INVITE_TOKEN);
  await expect(page.getByRole("heading", { name: "加入“Nordwind 外贸”？" })).toBeVisible();
  expect(page.url()).not.toContain(INVITE_TOKEN);
  expect(state.requests.filter((url) => url.includes("/invites/preview"))).toHaveLength(1);
  expect(state.requests.filter((url) => url.includes("/invites/accept"))).toHaveLength(0);
  expect(state.requests.some((url) => url.includes(INVITE_TOKEN))).toBe(false);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(
    INVITE_TOKEN,
  );
});

test("已登录打开 /join 但没有邀请令牌：显示粘贴邀请链接入口", async ({ page }) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.goto("/join");
  await expect(page.getByRole("textbox")).toBeVisible();
  await shoot(page, "19-join-signed-in-no-token");
});

/*
 * EA-02b：录入人 · 记录时间和“时间已校正”（states.md §4.1，样稿 18）。数据全部虚构。
 * SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/ea-02b-review/。
 */
const EA02B_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-02b-review");

async function shootTo(page: Page, name: string, prepare?: () => Promise<void>) {
  if (process.env.SHELL_SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  for (const viewport of [...VIEWPORTS, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    await prepare?.();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: `${EA02B_DIR}/${name}-${viewport.width}x${viewport.height}.png`,
    });
  }
  if (original) await page.setViewportSize(original);
}

function listRow(
  n: number,
  company: string | null,
  contact: string | null,
  country: string | null,
  recorder: string,
  captured: string | null,
  corrected = false,
) {
  return {
    ...lead(),
    id: `1ead0000-0000-4000-8000-00000000010${n}`,
    confirmed_data: company || contact ? { company, contact_name: contact, country } : null,
    // EA-19：卡片字段由服务器给。
    confirmation_state: company || contact ? "confirmed" : "none",
    display: { company, contact_name: contact, country, product: null },
    recorder_name: recorder,
    first_captured_at: captured,
    first_captured_at_corrected: corrected,
    messages: [],
  };
}

const LIST = [
  listRow(1, "Nordlicht Haushalt GmbH", "Lena Vogt", "德国", "王小雨", "2026-03-12T09:14:00Z"),
  listRow(2, "Hemma AB", "Jonas Berg", "瑞典", "李强", "2026-03-12T08:12:00Z", true),
  listRow(
    3,
    "Kurashi Store",
    "Aiko Tanaka",
    "日本",
    "zhang.wei.export2024.long.name",
    "2026-03-11T15:30:00Z",
    true,
  ),
  listRow(4, null, null, null, "陈一", null),
  listRow(
    5,
    "Società Italiana Arredamenti per la Casa S.p.A.",
    "Giulia Romano",
    "意大利",
    "王小雨",
    "2026-03-11T14:02:00Z",
  ),
];

test("EA-02b 客户列表：每位客户下面一行“录入人 · 记录时间”，被校正时跟标签，任何宽度都不加列", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.route("**/api/v1/exhibitions/*/leads", (route) =>
    json(route, {
      items: LIST,
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 0 },
      filter: "all",
      q: null,
    }),
  );
  await page.goto("/leads");
  const lines = page.getByTestId("recorder-line");
  await expect(lines).toHaveCount(5);
  await expect(lines.nth(0)).toHaveText("录入人 王小雨\u00a0· ，记录时间 03-12 10:14");
  await expect(lines.nth(1)).toContainText("03-12 09:12");
  await expect(lines.nth(1).locator('[data-tone="note"]')).toHaveAttribute(
    "title",
    "手机时间不准，这条记录改用了上传时的时间。",
  );
  await expect(lines.nth(3)).toHaveText("录入人 陈一");
  await expect(page.getByRole("columnheader", { name: "录入人" })).toHaveCount(0);
  for (const viewport of [...VIEWPORTS, { width: 1280, height: 800 }]) {
    await page.setViewportSize(viewport);
    await noHorizontalOverflow(page);
    // 长名字只省略名字：时间和标签完整显示。
    const fits = await lines.nth(2).evaluate((line) => {
      const box = line.getBoundingClientRect();
      return [...line.querySelectorAll(".tabular-nums, [data-tone]")].every(
        (item) => item.getBoundingClientRect().right <= box.right + 0.5,
      );
    });
    expect(fits).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await shootTo(page, "01-list", async () => {
    await page.getByRole("list", { name: "客户" }).scrollIntoViewIfNeeded();
  });
});

/*
 * EA-19 客户卡片、筛选、导出（样稿 05-01、12、22，states.md §4“客户列表”、§5）。
 * SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/ea-19/（手机两种尺寸 + 桌面 1024、1280）。
 */
const EA19_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-19");

async function shootEa19(page: Page, name: string, desktop = false) {
  if (process.env.SHELL_SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  const sizes = desktop
    ? [...VIEWPORTS, { width: 1024, height: 768 }, { width: 1280, height: 800 }]
    : VIEWPORTS;
  for (const viewport of sizes) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${EA19_DIR}/${name}-${viewport.width}x${viewport.height}.png` });
  }
  if (original) await page.setViewportSize(original);
}

function card(
  n: number,
  display: {
    company: string | null;
    contact_name: string | null;
    country: string | null;
    product: string | null;
  },
  extra: Record<string, unknown> = {},
) {
  return {
    ...lead(),
    id: `1ead0000-0000-4000-8000-00000000020${n}`,
    messages: [],
    recorder_name: "王小雨",
    first_captured_at: "2026-03-12T09:14:00Z",
    first_captured_at_corrected: false,
    processing_state: "idle",
    confirmation_state: "pending",
    can_confirm: true,
    display,
    ...extra,
  };
}

const CARDS = [
  card(
    1,
    { company: null, contact_name: null, country: null, product: null },
    {
      confirmation_state: "none",
      processing_state: "processing",
      first_captured_at: "2026-03-12T09:20:00Z",
    },
  ),
  card(2, {
    company: "Nordlicht Haushalt",
    contact_name: "Lena Vogt",
    country: "Germany",
    product: "硅胶收纳盒",
  }),
  card(
    3,
    {
      company: "Kurashi Store",
      contact_name: "Aiko Tanaka",
      country: "Japan",
      product: "不锈钢保温杯",
    },
    {
      recorder_name: "陈一",
      processing_state: "processing",
      first_captured_at: "2026-03-12T09:05:00Z",
    },
  ),
  card(
    4,
    { company: "Casa Brisa", contact_name: null, country: "Spain", product: "竹制砧板" },
    {
      confirmation_state: "confirmed",
      recorder_name: "李强",
      first_captured_at: "2026-03-12T08:58:00Z",
    },
  ),
  card(
    5,
    { company: null, contact_name: null, country: null, product: null },
    {
      confirmation_state: "none",
      processing_state: "failed",
      recorder_name: "陈一",
      first_captured_at: "2026-03-12T07:55:00Z",
    },
  ),
  card(
    6,
    { company: "Hemma AB", contact_name: "Jonas Berg", country: null, product: null },
    {
      confirmation_state: "confirmed",
      first_captured_at_corrected: true,
    },
  ),
  card(
    7,
    {
      company: "Società Italiana Arredamenti per la Casa e il Giardino S.p.A.",
      contact_name: "Giulia Romano-Bellandi di Montefiore",
      country: "Italy",
      product: "户外藤编家具，多种尺寸和颜色",
    },
    {
      recorder_name: "zhang.wei.export2024.long.name",
      first_captured_at_corrected: true,
      confirmation_state: "confirmed",
    },
  ),
];

test("EA-19 客户卡片：三行、整张卡片是链接、没有删除；筛选只在“待确认”带数量；各宽度不溢出", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  let release: () => void = () => undefined;
  const pendingGate = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/v1\/exhibitions\/[^/]+\/leads(\?.*)?$/, async (route) => {
    const filter = new URL(route.request().url()).searchParams.get("filter") ?? "all";
    if (filter === "pending") {
      await pendingGate;
      return json(route, {
        items: [],
        next_offset: null,
        exhibition_timezone: "Europe/Berlin",
        counts: { pending: 0 },
        filter,
        q: null,
      });
    }
    return json(route, {
      items: CARDS,
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 5 },
      filter,
      q: null,
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/leads");
  const list = page.getByRole("list", { name: "客户" });
  const cards = list.getByRole("link");
  await expect(cards).toHaveCount(CARDS.length);
  await expect(cards.nth(1)).toHaveAttribute("href", `/leads/${CARDS[1].id}`);
  await expect(cards.nth(1)).toContainText("Lena Vogt Nordlicht Haushalt");
  await expect(cards.nth(1)).toContainText("Germany · 硅胶收纳盒");
  await expect(cards.nth(0)).toContainText("未命名客户");
  await expect(cards.nth(0)).toContainText("整理中");
  await expect(cards.nth(4)).toContainText("整理失败");
  await expect(cards.nth(5)).toContainText("时间已校正");
  await expect(list.getByRole("button")).toHaveCount(0);
  await expect(page.getByText("新建客户")).toHaveCount(0);
  await expect(page.getByText(/共 \d+ 位/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "待确认 5" })).toBeVisible();
  await expect(page.getByText("已确认 18 位")).toBeVisible();
  for (const viewport of [
    ...VIEWPORTS,
    { width: 1024, height: 768 },
    { width: 1280, height: 800 },
  ]) {
    await page.setViewportSize(viewport);
    await noHorizontalOverflow(page);
    const heights = await cards.evaluateAll((items) =>
      items.map((item) => item.getBoundingClientRect().height),
    );
    expect(Math.min(...heights)).toBeGreaterThanOrEqual(48);
    // 长名字只省略录入人名字：时间和标签完整显示。
    const fits = await cards
      .nth(6)
      .getByTestId("recorder-line")
      .evaluate((line) => {
        const box = line.getBoundingClientRect();
        return [...line.querySelectorAll(".tabular-nums, [data-tone]")].every(
          (item) => item.getBoundingClientRect().right <= box.right + 0.5,
        );
      });
    expect(fits).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await shootEa19(page, "01-cards", true);
  await list.evaluate((node) => node.lastElementChild?.scrollIntoView());
  await shootEa19(page, "02-cards-scrolled");
  await page.evaluate(() => window.scrollTo(0, 0));

  // 切换筛选：按钮立刻选中，旧列表留着，细进度条不占布局。
  const before = await list.boundingBox();
  await page.getByRole("button", { name: "待确认 5" }).click();
  await expect(page.getByRole("button", { name: "待确认 5" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId("filter-progress")).toBeVisible();
  await expect(cards).toHaveCount(CARDS.length);
  expect((await list.boundingBox())?.y).toBe(before?.y);
  await shootEa19(page, "03-filter-loading");
  release();
  await expect(page.getByText("没有待确认的客户")).toBeVisible(); // 替身里的 /me 是管理员
  await expect(page.getByRole("button", { name: "待确认", exact: true })).toBeVisible();
  await shootEa19(page, "04-pending-empty-admin");
});

test("EA-19 导出：面板写全队没确认过的人数、按钮不带数字；有跳过的行时提示条不自动消失", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.route(/\/api\/v1\/exhibitions\/[^/]+\/leads(\?.*)?$/, (route) =>
    json(route, {
      items: CARDS.slice(1, 4),
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 5 },
      filter: "all",
      q: null,
    }),
  );
  let finish: () => void = () => undefined;
  const exportGate = new Promise<void>((resolve) => (finish = resolve));
  await page.route("**/api/v1/exhibitions/*/export.xlsx", async (route) => {
    await exportGate;
    return route.fulfill({
      status: 200,
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      headers: { "X-Export-Rows": "16", "X-Export-Skipped-Rows": "2" },
      body: "x",
    });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/leads");
  await page.getByRole("button", { name: "导出", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "导出 Excel" });
  await expect(dialog).toContainText("导出只含已确认的 18 位，还有 5 位没有确认过。");
  await expect(dialog.getByRole("button", { name: "先去确认", exact: true })).toBeVisible();
  await shootEa19(page, "05-export-panel");
  await dialog.getByRole("button", { name: "导出 18 位" }).click();
  await expect(dialog.getByRole("button", { name: "正在生成表格…" })).toBeVisible();
  await shootEa19(page, "06-exporting");
  finish();
  const toast = page.getByRole("status").filter({ hasText: "已导出 16 位" });
  await expect(toast).toContainText(
    "已导出 16 位。另有 2 位客户的资料有问题，没有导出，请截图告诉团队管理员。",
  );
  await page.waitForTimeout(4500);
  await expect(toast).toBeVisible();
  await shootEa19(page, "07-export-skipped");
  await toast.getByRole("button", { name: "知道了" }).click();
  await expect(toast).toHaveCount(0);
});

test("EA-19 从客户详情删除后回到列表：不闪空；重新读取失败时保留旧列表并提示可能不是最新的", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  const target = card(2, {
    company: "Nordlicht Haushalt",
    contact_name: "Lena Vogt",
    country: "Germany",
    product: "硅胶收纳盒",
  });
  let listReads = 0;
  await page.route(/\/api\/v1\/exhibitions\/[^/]+\/leads(\?.*)?$/, (route) => {
    listReads += 1;
    if (listReads > 1) return json(route, { error: { code: "SERVER", message: "x" } }, 503);
    return json(route, {
      items: [target, ...CARDS.slice(2, 5)],
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 5 },
      filter: "all",
      q: null,
    });
  });
  await page.route(`**/api/v1/leads/${target.id}`, (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({ status: 204 })
      : json(route, { ...lead(), ...target, messages: lead().messages }),
  );
  // EA-20 C17：确认面板打开时读删除摘要（没有别人录的，主操作“删除客户”）。
  await page.route(`**/api/v1/leads/${target.id}/delete-summary`, (route) =>
    json(route, {
      record_count: 1,
      others_record_count: 0,
      other_recorder_count: 0,
      other_recorders: [],
    }),
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/leads");
  const cards = page.getByRole("list", { name: "客户" }).getByRole("link");
  await expect(cards).toHaveCount(4);
  await cards.first().click();
  // EA-20 C17：“更多操作”里删除，确认面板里点“删除客户”。
  await page
    .getByRole("region", { name: "更多操作" })
    .getByRole("button", { name: "删除这位客户" })
    .click();
  await page.getByRole("dialog").getByRole("button", { name: "删除客户", exact: true }).click();
  await expect(page).toHaveURL(/\/leads$/);
  // 先显示离开时的列表（去掉删除的那位），不出现空状态或骨架。
  await expect(cards).toHaveCount(3);
  // “已删除 X”是浮动提示条（position: fixed），不把列表往下推。
  const notice = page.getByRole("status").filter({ hasText: "已删除" });
  await expect(notice).toBeVisible();
  expect(await notice.evaluate((node) => getComputedStyle(node.parentElement!).position)).toBe(
    "fixed",
  );
  const searchTop = (await page.getByRole("searchbox", { name: "搜索客户" }).boundingBox())!.y;
  await expect(notice).toHaveCount(0, { timeout: 6000 });
  expect((await page.getByRole("searchbox", { name: "搜索客户" }).boundingBox())!.y).toBe(
    searchTop,
  );
  await expect(page.getByText("这个展会还没有客户")).toHaveCount(0);
  const banner = page.getByRole("status").filter({ hasText: "客户列表可能不是最新的" });
  await expect(banner).toBeVisible();
  await expect(cards).toHaveCount(3);
  await shootEa19(page, "08-refresh-failed");
  await banner.getByRole("button", { name: "重新读取" }).click();
  await expect(banner).toContainText("服务暂时不可用，请稍后再试。");
  await shootEa19(page, "09-refresh-failed-again");
});

test("EA-19 Designer 复核：长搜索词和三位数的待确认数量不撑宽页面；占位文字用 muted；删除提示不推动页面", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.route(/\/api\/v1\/exhibitions\/[^/]+\/leads(\?.*)?$/, (route) => {
    const q = new URL(route.request().url()).searchParams.get("q");
    return json(route, {
      items: q ? [] : CARDS.slice(1, 4),
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 999 },
      filter: "all",
      q,
    });
  });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/leads");
  await expect(page.getByRole("button", { name: "待确认 999" })).toBeVisible();
  const search = page.getByRole("searchbox", { name: "搜索客户" });
  // 占位文字的颜色是 muted（#5a6b66，白底 5.63:1）。
  expect(await search.evaluate((input) => getComputedStyle(input, "::placeholder").color)).toBe(
    "rgb(90, 107, 102)",
  );
  const exportButton = page.getByRole("button", { name: "导出", exact: true });
  const rightEdge = async () => (await exportButton.boundingBox())!;
  const before = await rightEdge();
  // 三位数的待确认数量：页面不横向溢出，右边距不变窄。
  await noHorizontalOverflow(page);
  expect(before.x + before.width).toBeLessThanOrEqual(360 - 16);
  const lastFilter = (await page.getByRole("button", { name: "我录的" }).boundingBox())!;
  expect(lastFilter.x + lastFilter.width).toBeLessThanOrEqual(before.x + before.width);
  for (const term of ["zhang.wei.export2024.longname@nordwind.de", "W".repeat(99)]) {
    await search.fill(term);
    await expect(page.getByText(`没有找到 “${term}”`)).toBeVisible();
    await noHorizontalOverflow(page);
    const after = await rightEdge();
    expect(after.x + after.width).toBe(before.x + before.width);
  }
  await shootEa19(page, "10-long-search-no-result");
});

test("EA-19 O1：在长详情页底部删除客户后回到列表，从顶部开始；筛选和搜索词不变；不闪空、不出现删除的客户（360×640）", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  const target = card(2, {
    company: "Nordlicht Haushalt",
    contact_name: "Lena Vogt",
    country: "Germany",
    product: "硅胶收纳盒",
  });
  const others = Array.from({ length: 8 }, (_, i) =>
    card(i + 3, {
      company: `Casa Brisa ${i}`,
      contact_name: `Marco Ruiz ${i}`,
      country: "Spain",
      product: "竹制砧板",
    }),
  );
  let deleted = false;
  await page.route(/\/api\/v1\/exhibitions\/[^/]+\/leads(\?.*)?$/, (route) => {
    const params = new URL(route.request().url()).searchParams;
    return json(route, {
      items: deleted ? others : [target, ...others],
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 5 },
      filter: params.get("filter") ?? "all",
      q: params.get("q"),
    });
  });
  const longMessages = Array.from({ length: 12 }, (_, i) => ({
    ...lead().messages[0],
    id: `m0000000-0000-4000-8000-0000000005${String(i).padStart(2, "0")}`,
    sequence: i + 1,
    content: "客户对硅胶收纳盒很感兴趣，要三种颜色的报价和样品，下周回复。".repeat(3),
  }));
  await page.route(`**/api/v1/leads/${target.id}`, (route) => {
    if (route.request().method() === "DELETE") {
      deleted = true;
      return route.fulfill({ status: 204 });
    }
    return json(route, {
      ...lead(),
      ...target,
      confirmed_data: {
        contact_name: "Lena Vogt",
        company: "Nordlicht Haushalt",
        country: "Germany",
      },
      messages: longMessages,
    });
  });
  // EA-20 C17：确认面板打开时读删除摘要（没有别人录的，主操作“删除客户”）。
  await page.route(`**/api/v1/leads/${target.id}/delete-summary`, (route) =>
    json(route, {
      record_count: 1,
      others_record_count: 0,
      other_recorder_count: 0,
      other_recorders: [],
    }),
  );
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/leads");
  const search = page.getByRole("searchbox", { name: "搜索客户" });
  await search.fill("a");
  await page.getByRole("button", { name: "待确认 5" }).click();
  const cards = page.getByRole("list", { name: "客户" }).getByRole("link");
  await expect(cards).toHaveCount(9);
  await cards.filter({ hasText: "Lena Vogt" }).click();
  await expect(page).toHaveURL(new RegExp(`/leads/${target.id}$`));

  // 删除在长详情页的底部（EA-20 C17：“更多操作”里的“删除这位客户”）。
  const remove = page
    .getByRole("region", { name: "更多操作" })
    .getByRole("button", { name: "删除这位客户" });
  await remove.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(640);
  // 记下回到列表时有没有出现过空状态或骨架（EA-14 第 5 条）。
  await page.evaluate(() => {
    const seen = { flash: false };
    (window as unknown as { __seen: typeof seen }).__seen = seen;
    new MutationObserver(() => {
      const text = document.body.innerText;
      if (text.includes("正在读取…") || text.includes("这个展会还没有客户")) seen.flash = true;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await remove.click();
  await page.getByRole("dialog").getByRole("button", { name: "删除客户", exact: true }).click();
  await expect(page).toHaveURL(/\/leads$/);
  // “已删除 X”只出现一次（外壳的 FlashNotice）。
  await expect(page.getByRole("status").filter({ hasText: "已删除" })).toHaveCount(1);

  // (1) 从顶部开始：搜索框、筛选和第一张卡片都在屏幕里。
  await expect(cards).toHaveCount(8);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  // 截图趁“已删除 X”还在（4 秒）时拍。
  await shootEa19(page, "11-after-delete-top");
  await expect(search).toBeInViewport();
  await expect(page.getByRole("group", { name: "筛选" })).toBeInViewport();
  await expect(cards.first()).toBeInViewport();
  // (2) 筛选和搜索词保持原样。
  await expect(search).toHaveValue("a");
  await expect(page.getByRole("button", { name: "待确认 5" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // (3) 没有闪空或骨架，删除的客户不出现。
  await expect(page.getByText("Lena Vogt")).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as unknown as { __seen: { flash: boolean } }).__seen.flash),
  ).toBe(false);
});

test("EA-19 U2：删除按钮快速连点三次只删一位，回到列表顶部后不会点开别的客户；稍后正常点卡片能打开（360×640）", async ({
  page,
}) => {
  await stub(page, backend({ last: FRANKFURT }));
  const target = card(2, {
    company: "Nordlicht Haushalt",
    contact_name: "Lena Vogt",
    country: "Germany",
    product: "硅胶收纳盒",
  });
  const others = Array.from({ length: 8 }, (_, i) =>
    card(i + 3, {
      company: `Casa Brisa ${i}`,
      contact_name: `Marco Ruiz ${i}`,
      country: "Spain",
      product: "竹制砧板",
    }),
  );
  let deleted = false;
  await page.route(/\/api\/v1\/exhibitions\/[^/]+\/leads(\?.*)?$/, (route) =>
    json(route, {
      items: deleted ? others : [target, ...others],
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 5 },
      filter: "all",
      q: null,
    }),
  );
  const deletes: string[] = [];
  const opened: string[] = [];
  await page.route(/\/api\/v1\/leads\/[^/]+$/, (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop()!;
    if (route.request().method() === "DELETE") {
      deletes.push(id);
      deleted = true;
      return route.fulfill({ status: 204 });
    }
    opened.push(id);
    const row = [target, ...others].find((item) => item.id === id)!;
    return json(route, { ...lead(), ...row, messages: lead().messages });
  });
  await page.route(`**/api/v1/leads/${target.id}/delete-summary`, (route) =>
    json(route, {
      record_count: 1,
      others_record_count: 0,
      other_recorder_count: 0,
      other_recorders: [],
    }),
  );
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/leads");
  const cards = page.getByRole("list", { name: "客户" }).getByRole("link");
  await expect(cards).toHaveCount(9);
  await cards.first().click();
  await expect(page).toHaveURL(new RegExp(`/leads/${target.id}$`));
  await page
    .getByRole("region", { name: "更多操作" })
    .getByRole("button", { name: "删除这位客户" })
    .click();
  const confirm = page.getByRole("dialog").getByRole("button", { name: "删除客户", exact: true });
  await expect(confirm).toBeVisible();
  const box = (await confirm.boundingBox())!;
  opened.length = 0;
  // 同一个位置连点三次，间隔 200ms（手指在主按钮上多按了两下）。
  for (let i = 0; i < 3; i += 1) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(200);
  }
  await page.waitForTimeout(300);
  expect(deletes).toEqual([target.id]);
  await expect(page).toHaveURL(/\/leads$/);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(opened).toEqual([]);
  await expect(page.getByRole("status").filter({ hasText: "已删除" })).toHaveCount(1);
  await expect(cards).toHaveCount(8);
  // 过一会儿正常点一张卡片：能打开。
  await page.waitForTimeout(800);
  await cards.first().click();
  await expect(page).toHaveURL(new RegExp(`/leads/${others[0].id}$`));
});

/*
 * EA-19 U2 复验（QA EA-QA-20）：按用户停手 400 毫秒算的保护（lib/delete-tap-guard.ts）。
 * 同一个位置连点删除面板的主按钮；断言只删一位、停在列表顶部、没有打开别的客户、提示一次。
 */
async function u2Setup(
  page: Page,
  options: {
    others?: number;
    deleteDelayMs?: number;
    viewport?: { width: number; height: number };
  } = {},
) {
  await stub(page, backend({ last: FRANKFURT }));
  const target = card(2, {
    company: "Nordlicht Haushalt",
    contact_name: "Lena Vogt",
    country: "Germany",
    product: "硅胶收纳盒",
  });
  const others = Array.from({ length: options.others ?? 8 }, (_, i) =>
    card(i + 3, {
      company: `Casa Brisa ${i}`,
      contact_name: `Marco Ruiz ${i}`,
      country: "Spain",
      product: "竹制砧板",
    }),
  );
  let deleted = false;
  await page.route(/\/api\/v1\/exhibitions\/[^/]+\/leads(\?.*)?$/, (route) =>
    json(route, {
      items: deleted ? others : [target, ...others],
      next_offset: null,
      exhibition_timezone: "Europe/Berlin",
      counts: { pending: 5 },
      filter: "all",
      q: null,
    }),
  );
  const deletes: string[] = [];
  const opened: string[] = [];
  await page.route(/\/api\/v1\/leads\/[^/]+$/, async (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop()!;
    if (route.request().method() === "DELETE") {
      deletes.push(id);
      if (options.deleteDelayMs) await new Promise((r) => setTimeout(r, options.deleteDelayMs));
      deleted = true;
      return route.fulfill({ status: 204 });
    }
    opened.push(id);
    const row = [target, ...others].find((item) => item.id === id)!;
    return json(route, {
      ...lead(),
      ...row,
      confirmed_data: { contact_name: row.display.contact_name, company: row.display.company },
      messages: lead().messages,
    });
  });
  await page.route(/\/api\/v1\/leads\/[^/]+\/delete-summary$/, (route) =>
    json(route, {
      record_count: 1,
      others_record_count: 0,
      other_recorder_count: 0,
      other_recorders: [],
    }),
  );
  await page.setViewportSize(options.viewport ?? { width: 360, height: 640 });
  await page.goto("/leads");
  const cards = page.getByRole("list", { name: "客户" }).getByRole("link");
  await expect(cards).toHaveCount(others.length + 1);
  await cards.first().click();
  await expect(page).toHaveURL(new RegExp(`/leads/${target.id}$`));
  await page
    .getByRole("region", { name: "更多操作" })
    .getByRole("button", { name: "删除这位客户" })
    .click();
  const confirm = page.getByRole("dialog").getByRole("button", { name: "删除客户", exact: true });
  await expect(confirm).toBeEnabled();
  const box = (await confirm.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  opened.length = 0;
  const tap = async (n: number, gapMs: number) => {
    for (let i = 0; i < n; i += 1) {
      await page.mouse.click(at.x, at.y);
      if (i < n - 1) await page.waitForTimeout(gapMs);
    }
  };
  const markDeleted = () => {
    deleted = true;
  };
  return { target, others, cards, deletes, opened, tap, at, markDeleted };
}

async function expectStayedOnList(page: Page, u2: Awaited<ReturnType<typeof u2Setup>>) {
  expect(u2.deletes).toEqual([u2.target.id]);
  await expect(page).toHaveURL(/\/leads$/);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(u2.opened).toEqual([]);
  await expect(page.getByRole("status").filter({ hasText: "已删除" })).toHaveCount(1);
}

for (const [n, gap] of [
  [3, 300],
  [5, 200],
] as const) {
  test(`EA-19 U2 复验：删除按钮连点 ${n} 下、间隔 ${gap}ms，只删一位，不打开别的客户（360×640）`, async ({
    page,
  }) => {
    const u2 = await u2Setup(page);
    await u2.tap(n, gap);
    await page.waitForTimeout(300);
    await expectStayedOnList(page, u2);
    await expect(u2.cards).toHaveCount(u2.others.length);
  });
}

test("EA-19 U2 复验：DELETE 慢 1.5 秒、期间每 250ms 点一下，回到列表后也不打开别的客户", async ({
  page,
}) => {
  const u2 = await u2Setup(page, { deleteDelayMs: 1500 });
  await u2.tap(10, 250); // 约 2.25 秒，跨过 DELETE 返回和回到列表
  await page.waitForTimeout(300);
  await expectStayedOnList(page, u2);
});

test("EA-19 U2 复验：最后一下之后停 600ms，再点卡片能打开", async ({ page }) => {
  const u2 = await u2Setup(page);
  await u2.tap(5, 200);
  await page.waitForTimeout(600);
  await expectStayedOnList(page, u2);
  await u2.cards.first().click();
  await expect(page).toHaveURL(new RegExp(`/leads/${u2.others[0].id}$`));
});

test("EA-19 U2 复验：保护期间在卡片上按 Enter（键盘）照常打开", async ({ page }) => {
  const u2 = await u2Setup(page);
  await u2.tap(3, 150);
  // 紧接着（离最后一下不到 400ms）用键盘打开第一张卡片。
  await u2.cards.first().focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/leads/${u2.others[0].id}$`));
  expect(u2.deletes).toEqual([u2.target.id]);
});

test("EA-19 U2 复验：横屏 640×360 删掉唯一一位客户后多点几下，“去记录”不跳转", async ({ page }) => {
  const u2 = await u2Setup(page, { others: 0, viewport: { width: 640, height: 360 } });
  await page.mouse.click(u2.at.x, u2.at.y);
  await expect(page).toHaveURL(/\/leads$/);
  const goRecord = page.getByRole("link", { name: "去记录" });
  await expect(goRecord).toBeVisible();
  // 多按的几下确实落在“去记录”上，这个用例才有意义。
  expect(
    await page.evaluate(
      ([x, y]) => document.elementFromPoint(x, y)?.closest("a")?.textContent ?? null,
      [u2.at.x, u2.at.y] as const,
    ),
  ).toBe("去记录");
  await page.mouse.click(u2.at.x, u2.at.y);
  await page.waitForTimeout(150);
  await page.mouse.click(u2.at.x, u2.at.y);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/\/leads$/);
  expect(u2.deletes).toEqual([u2.target.id]);
  await expect(page.getByRole("status").filter({ hasText: "已删除" })).toHaveCount(1);
});

test("EA-19 N1：“重新确认”查到已删除后回到列表，约 300ms 后的点按不打开别的客户（360×640）", async ({
  page,
}) => {
  const u2 = await u2Setup(page);
  // DELETE 的回应丢了，重新读取也失败 → “没能确认是否删除成功”，主按钮“重新确认”；
  // 再读一次是 404 → 按删除成功处理，回到列表。
  let reads = 0;
  await page.route(`**/api/v1/leads/${u2.target.id}`, (route) => {
    if (route.request().method() === "DELETE") {
      u2.deletes.push(u2.target.id);
      return route.abort("failed");
    }
    reads += 1;
    if (reads > 1) u2.markDeleted();
    return reads === 1
      ? json(route, { error: { code: "SERVER", message: "x" } }, 503)
      : json(route, { error: { code: "NOT_FOUND", message: "x" } }, 404);
  });
  await page.mouse.click(u2.at.x, u2.at.y);
  const again = page.getByRole("dialog").getByRole("button", { name: "重新确认" });
  await expect(again).toBeVisible();
  await page.waitForTimeout(600); // 和第一次点按隔开，旧的保护已经结束
  const box = (await again.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const clickedAt = Date.now();
  await page.mouse.click(at.x, at.y);
  await expect(page).toHaveURL(/\/leads$/);
  // 在列表的第一张卡片上点：第一下离点“重新确认”约 280ms（QA 复现的 275–420ms 范围），之后每 300ms 一下。
  const card = (await u2.cards.first().boundingBox())!;
  const onCard = { x: card.x + card.width / 2, y: card.y + card.height / 2 };
  await page.waitForTimeout(Math.max(0, 280 - (Date.now() - clickedAt)));
  for (let i = 0; i < 3; i += 1) {
    await page.mouse.click(onCard.x, onCard.y);
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/\/leads$/);
  expect(u2.opened).toEqual([]);
  expect(u2.deletes).toEqual([u2.target.id]);
});

/*
 * QA 的 U-matrix（3、5 下 × 20–700ms）在替身后端上的版本，只在 EA19_U2_MATRIX=1 时跑，用来报数，
 * 不进常规套件。结果写到 test-results/u2-matrix.json。
 */
test.describe("EA-19 U2 matrix（可选）", () => {
  test.skip(process.env.EA19_U2_MATRIX !== "1", "只在报数时跑");
  const results: Record<string, unknown>[] = [];
  for (const n of [3, 5])
    for (const gap of [20, 80, 150, 200, 300, 400, 500, 700]) {
      test(`U-matrix ${n} taps ${gap} ms`, async ({ page }) => {
        const u2 = await u2Setup(page);
        await page.evaluate(() => {
          const w = window as unknown as { __downs: number[] };
          w.__downs = [];
          document.addEventListener(
            "pointerdown",
            () => w.__downs.push(Math.round(performance.now())),
            true,
          );
        });
        await u2.tap(n, gap);
        const downs = await page
          .evaluate(() => (window as unknown as { __downs?: number[] }).__downs ?? [])
          .catch(() => []);
        await page.waitForTimeout(2500);
        const url = new URL(page.url()).pathname;
        const notices = await page.getByRole("status").filter({ hasText: "已删除" }).count();
        let laterOpens = false;
        if (url === "/leads") {
          await page.waitForTimeout(400);
          await u2.cards.first().click();
          laterOpens = await page
            .waitForURL(/\/leads\/[0-9a-f-]+$/, { timeout: 5000 })
            .then(() => true)
            .catch(() => false);
        }
        const row = {
          n,
          gap,
          deletes: u2.deletes.length,
          openedOther: url !== "/leads" || u2.opened.length > 0,
          laterOpens,
          notices,
          downGaps: downs.slice(1).map((t: number, i: number) => t - downs[i]),
        };
        results.push(row);
        const fs = await import("node:fs");
        fs.writeFileSync("test-results/u2-matrix.json", JSON.stringify(results, null, 1));
      });
    }
});

function detail(timezone: string) {
  const message = (n: number, name: string, at: string, corrected: boolean, content: string) => ({
    id: `m0000000-0000-4000-8000-0000000002${n.toString().padStart(2, "0")}`,
    client_message_id: `m0000000-0000-4000-8000-0000000003${n.toString().padStart(2, "0")}`,
    content,
    recorded_at: at,
    captured_at: at,
    captured_at_corrected: corrected,
    created_by_name: name,
    sequence: n,
  });
  return {
    ...lead(),
    exhibition_timezone: timezone,
    recorder_name: "王小雨",
    messages: [
      message(
        1,
        "王小雨",
        "2026-03-12T09:14:00Z",
        false,
        "汉堡的进口商，要硅胶折叠收纳盒三种颜色。",
      ),
      message(2, "李强", "2026-03-12T08:12:00Z", true, "补充：每色 2000 个，目标价 1.8 欧。"),
      message(
        10,
        "zhang.wei.export2024.long.name",
        "2026-03-11T15:30:00Z",
        true,
        "样品寄汉堡仓库。",
      ),
    ],
  };
}

for (const [label, timezone] of [
  ["02-detail", "Europe/Berlin"],
  ["03-detail-long-zone", "America/Argentina/Buenos_Aires"],
] as const) {
  test(`EA-02b 客户详情（${timezone}）：第 N 条 · 录入人 · 时间 时区名，被校正时跟标签，不溢出`, async ({
    page,
  }) => {
    await stub(page, backend({ last: FRANKFURT }));
    const iana = timezone !== "Europe/Berlin";
    if (iana)
      // 模拟不支持时区名称的浏览器：带 timeZoneName 时抛 RangeError，页面退回 IANA 名
      // （Edge 会显示“阿根廷标准时间”，看不到退回写法；Designer 要求截图画出退回）。
      await page.addInitScript(() => {
        const Original = Intl.DateTimeFormat;
        const Patched = function (
          locales?: string | string[],
          options?: Intl.DateTimeFormatOptions,
        ) {
          if (options?.timeZoneName) throw new RangeError("timeZoneName not supported");
          return new Original(locales, options);
        } as unknown as typeof Intl.DateTimeFormat;
        Object.assign(Patched, Original);
        Intl.DateTimeFormat = Patched;
      });
    await page.route(`**/api/v1/leads/${LEAD_ID}`, (route) => json(route, detail(timezone)));
    await page.goto(`/leads/${LEAD_ID}`);
    const titles = page.getByTestId("record-title-line");
    await expect(titles).toHaveCount(3);
    if (iana) {
      // IANA 名整体是一个单位，只在“/”后面可以折行（两个 <wbr>）。
      await expect(titles.nth(0)).toContainText("America/Argentina/Buenos_Aires");
      await expect(titles.nth(0).locator("wbr")).toHaveCount(2);
    }
    const time = timezone === "Europe/Berlin" ? "03-12 10:14" : "03-12 06:14";
    await expect(titles.nth(0)).toContainText(`第 1 条 · 王小雨 · ${time}`);
    await expect(titles.nth(0).getByText("时间已校正")).toHaveCount(0);
    await expect(titles.nth(1).getByText("时间已校正")).toHaveCount(1);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(`未命名客户 · ${time}`);
    for (const viewport of [...VIEWPORTS, { width: 1280, height: 800 }]) {
      await page.setViewportSize(viewport);
      await noHorizontalOverflow(page);
      const inside = await titles.evaluateAll((lines) =>
        lines.every((line) => {
          const box = line.getBoundingClientRect();
          return [...line.querySelectorAll("span")].every(
            (item) => item.getBoundingClientRect().right <= box.right + 0.5,
          );
        }),
      );
      expect(inside).toBe(true);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await shootTo(page, label, async () => {
      await titles.nth(0).scrollIntoViewIfNeeded();
    });
  });
}

/*
 * EA-20 A、B 组（PO 清单第 1–16 条中能在替身后端上验证的部分；真实链路见 team-invites*.spec.ts）。
 * SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/ea-20-ab-review/（360×640、390×844）。数据全部虚构。
 */
const EA20_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-20-ab-review");

async function shoot20(page: Page, name: string, prepare?: () => Promise<void>) {
  if (process.env.SHELL_SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await prepare?.();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${EA20_DIR}/${name}-${viewport.width}x${viewport.height}.png` });
  }
  if (original) await page.setViewportSize(original);
}

test("EA-20 第 1、2 条：“我的”的入口顺序；公司背景与术语是单独的编辑页，只提交改过的字段", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.goto("/me");
  await shoot20(page, "01-me");
  await page.getByRole("link", { name: "公司背景与术语" }).click();
  await expect(page).toHaveURL(/\/me\/company$/);
  await expect(page.getByRole("heading", { name: "公司背景与术语", level: 1 })).toBeVisible();
  await expect(page).toHaveTitle("公司背景与术语 · 展会线索助手");
  await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "返回我的" })).toHaveAttribute("href", "/me");
  const name = page.getByLabel("公司英文名");
  await expect(name).toHaveValue("");
  await expect(page.getByText("写英文跟进邮件时用作落款里的公司名。")).toBeVisible();
  const bar = page.getByRole("region", { name: "保存公司背景与术语" });
  await expectBottomBar(page, bar);
  await noHorizontalOverflow(page);
  const axe = await new AxeBuilder({ page }).include("main").include("section").analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await shoot20(page, "02-company-admin");

  // 14-16：超出字数上限，输入时就显示；“保存”不禁用，点了不发请求，焦点落到超限的字段。
  const background = page.getByLabel("公司介绍");
  await background.fill("宁波家居用品出口。" + "字".repeat(5317));
  await expect(page.getByText("最多 5000 个字，现在多了 326 个。")).toBeVisible();
  await expect(background).toHaveAttribute("aria-invalid", "true");
  await bar.getByRole("button", { name: "保存" }).click();
  await expect(background).toBeFocused();
  expect(state.teamPatches).toEqual([]);
  await shoot20(page, "03-company-over-limit", () => background.focus());

  await background.fill(state.team.company_background);
  await expect(page.getByText(/现在多了/)).toHaveCount(0);
  await name.fill("  Nordwind Trading Co., Ltd.  ");
  await bar.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已保存" })).toBeVisible();
  await expect(name).toHaveValue("Nordwind Trading Co., Ltd.");
  expect(state.teamPatches).toHaveLength(1);
  expect(Object.keys(state.teamPatches[0]).sort()).toEqual(["company_name", "request_id"]);
  await shoot20(page, "04-company-saved");
});

test("EA-20 第 2 条：保存没有回应 → 按编号查询；查询也失败 → “重新确认”；确认没处理 → “没保存成功”", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  state.teamReplies.push("abort");
  state.receiptReplies.push("abort", { status: 200, body: { accepted: [] } });
  await stub(page, state);
  await page.goto("/me/company");
  await page.getByLabel("公司英文名").fill("Nordwind Trading");
  const bar = page.getByRole("region", { name: "保存公司背景与术语" });
  await bar.getByRole("button", { name: "保存" }).click();
  const banner = page.getByRole("alert").filter({ hasText: "没能确认是否保存成功" });
  await expect(banner).toContainText("连接不上，请检查网络后重新确认。你的修改还在这一页。");
  await expect(bar.getByRole("button", { name: "保存" })).toHaveCount(0);
  await shoot20(page, "05-company-unclear");
  await bar.getByRole("button", { name: "重新确认" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "没保存成功，请再试一次。" }),
  ).toBeVisible();
  expect(state.teamPatches).toHaveLength(1); // “重新确认”只查询，不重新提交
  await shoot20(page, "06-company-not-saved");
  await bar.getByRole("button", { name: "保存" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已保存" })).toBeVisible();
  expect(state.teamPatches[1].request_id).toBe(state.teamPatches[0].request_id);
});

test("EA-20 第 2 条：普通成员只读（14-07），没有“保存”，公司英文名“未填写”", async ({ page }) => {
  const state = backend({ last: FRANKFURT });
  state.role = "member";
  await stub(page, state);
  await page.goto("/me/company");
  await expect(page.getByText("只有管理员能修改。AI 整理时会参考这里的内容。")).toBeVisible();
  await expect(page.getByText("未填写")).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保存" })).toHaveCount(0);
  await noHorizontalOverflow(page);
  await shoot20(page, "07-company-member");
});

test("EA-20 第 3、4 条：我的展会先列出展会、新建是按钮；往年已结束的展会在切换面板里带年份", async ({
  page,
}) => {
  const state = backend({
    last: FRANKFURT,
    exhibitions: [
      exhibition(FRANKFURT, "法兰克福春季家居展", "Europe/Berlin", "2026-03-11", "2026-03-14"),
      exhibition(PARIS, "巴黎秋季采购展", "Europe/Paris", "2025-09-12", "2025-09-15"),
      exhibition(
        "e1a0c0de-0000-4000-8000-00000000000c",
        "广交会",
        "Asia/Shanghai",
        "2026-01-05",
        "2026-01-08",
      ),
    ],
  });
  await stub(page, state);
  await page.goto("/me/exhibitions");
  const list = page.getByRole("list", { name: "展会列表" });
  await expect(list.getByRole("listitem")).toHaveCount(3);
  // 列表写完整的日期范围（states.md 通用规则：同一年内的范围不带年份）。
  await expect(list).toContainText("已结束 · 9月12日–15日");
  // 列表在前，“新建展会”按钮在列表下面。
  const create = page.getByRole("link", { name: "新建展会" });
  const [listBox, createBox] = [await list.boundingBox(), await create.boundingBox()];
  expect(createBox!.y).toBeGreaterThan(listBox!.y + listBox!.height);
  expect(createBox!.height).toBeGreaterThanOrEqual(48);
  await expect(page).toHaveTitle("我的展会 · 展会线索助手");
  await shoot20(page, "08-my-exhibitions");

  await page.getByRole("button", { name: /当前展会：法兰克福春季家居展/ }).click();
  const sheet = page.getByRole("dialog", { name: "切换展会" });
  await expect(sheet.getByRole("button", { name: /巴黎秋季采购展/ })).toContainText(
    "已结束 · 2025年9月12日",
  );
  await expect(sheet.getByRole("button", { name: /广交会/ })).toContainText("已结束 · 1月5日");
  await shoot20(page, "09-switcher-past-year");
});

test("EA-20 第 5、6 条：标签标题跟着页面和当前展会；回到前台时重新读取当前展会", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.goto("/record");
  await expect(page).toHaveTitle("记录 · 法兰克福春季家居展 · 展会线索助手");
  // 另一台设备改了展会名：回到前台后顶部条和标题都更新，当前展会不变。
  state.exhibitions[1].name = "法兰克福家居展（改名）";
  const before = state.requests.filter((u) => u.endsWith("/exhibitions?limit=100")).length;
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(
    page.getByRole("button", { name: /当前展会：法兰克福家居展（改名）/ }),
  ).toBeVisible();
  expect(state.requests.filter((u) => u.endsWith("/exhibitions?limit=100")).length).toBe(
    before + 1,
  );
  await expect(page).toHaveTitle("记录 · 法兰克福家居展（改名） · 展会线索助手");
  await page.goto("/login");
});

test("EA-20 第 7、8 条：新建展会的字段级出错（带“!”图标）和“查询也失败 → 重新确认”", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.route("**/api/v1/exhibitions", (route) =>
    route.request().method() === "POST" ? route.abort("timedout") : route.fallback(),
  );
  state.receiptReplies.push("abort");
  await page.goto("/me/exhibitions/new");
  await expect(page).toHaveTitle("新建展会 · 展会线索助手");
  const bar = page.getByRole("region", { name: "新建展会操作" });
  await page.getByLabel("开始日期").fill("2026-09-12");
  await page.getByLabel("结束日期").fill("2026-09-10");
  // 第一次提交之前不报错（字数超限除外）。
  await expect(page.getByText("结束日期不能早于开始日期")).toHaveCount(0);
  await bar.getByRole("button", { name: "创建展会" }).click();
  const name = page.getByLabel("展会名称");
  await expect(name).toBeFocused();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("请填写展会名称")).toBeVisible();
  await expect(page.getByText("结束日期不能早于开始日期")).toBeVisible();
  await expect(page.getByLabel("结束日期")).toHaveAttribute("aria-invalid", "true");
  // “!”图标：18px alert 色圆，装饰（aria-hidden）。
  const icon = page.locator("[data-field-error-icon]").first();
  await expect(icon).toHaveAttribute("aria-hidden", "true");
  expect(await icon.evaluate((el) => Math.round(el.getBoundingClientRect().width))).toBe(18);
  await shoot20(page, "10-new-exhibition-errors", () => name.focus());
  await name.fill("米兰设计周");
  await expect(page.getByText("请填写展会名称")).toHaveCount(0);
  await bar.getByRole("button", { name: "创建展会" }).click();
  await expect(page.getByLabel("结束日期")).toBeFocused();
  await page.getByLabel("结束日期").fill("2026-09-15");
  await bar.getByRole("button", { name: "创建展会" }).click();
  const banner = page.getByRole("alert").filter({ hasText: "没能确认是否建成功" });
  await expect(banner).toContainText("连接不上，请检查网络后重新确认。填的内容还在。");
  await expect(bar.getByRole("button", { name: "重新确认" })).toBeVisible();
  await expect(name).toHaveValue("米兰设计周");
  await shoot20(page, "11-new-exhibition-unclear");
});

test("EA-20 第 10 条：登录页不再重复显示“登录”链接", async ({ page }) => {
  await stub(page, backend(), false);
  await page.goto("/login");
  await expect(page).toHaveTitle("登录 · 展会线索助手");
  await expect(page.getByRole("link", { name: "登录", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "注册账号" })).toBeVisible();
  await shoot20(page, "12-login");
});

test("EA-20 第 13、15 条：移除后列表没刷新 → “成员列表可能不是最新的”，重新读取；面板关上后焦点回到标题", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.route("**/api/v1/team/members/**", (route) =>
    route.request().method() === "DELETE"
      ? route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ removed_user_id: "x", transferred_notes: 0 }),
        })
      : route.fallback(),
  );
  await page.goto("/team");
  await expect(page.getByRole("link", { name: "返回我的" })).toBeVisible();
  // 键盘打开 Marco 的面板 → 移除。
  const row = page.getByRole("button", { name: /Marco/ });
  await row.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("button", { name: "移除出团队" }).click();
  state.memberReplies.push("abort", "abort");
  await page.getByRole("button", { name: "仍然移除" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "团队成员", level: 1 })).toBeFocused();
  const banner = page.getByRole("status").filter({ hasText: "成员列表可能不是最新的" });
  await expect(banner).toBeVisible();
  await expect(page.getByText(/^已移除 Marco。/)).toBeVisible();
  await shoot20(page, "13-team-stale");
  const deletes = state.requests.filter((u) => /\/team\/members\/.+/.test(u)).length;
  await banner.getByRole("button", { name: "重新读取" }).click();
  await expect(banner).toContainText("连接不上，请检查网络后再试一次。");
  await shoot20(page, "14-team-stale-failed");
  await banner.getByRole("button", { name: "重新读取" }).click();
  await expect(banner).toHaveCount(0);
  // “重新读取”只读列表，不重发删除。
  expect(state.requests.filter((u) => /\/team\/members\/.+/.test(u)).length).toBe(deletes);
});

test("EA-20 第 15 条：面板操作失败后焦点留在主按钮；关面板后焦点回到原来那一行", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await page.route("**/api/v1/team/members/**", (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({
            error: { code: "LAST_ADMIN", message: "团队至少要有一位管理员。" },
          }),
        })
      : route.fallback(),
  );
  await page.goto("/team");
  const row = page.getByRole("button", { name: /Marco/ });
  await row.focus();
  await page.keyboard.press("Enter");
  const promote = page.getByRole("button", { name: "升为管理员" });
  await promote.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("alert").filter({ hasText: "团队至少要有一位管理员。" }),
  ).toBeVisible();
  await expect(promote).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(row).toBeFocused();
});

test("EA-20 第 11、12 条：/join 结果出现时焦点到标题；加入 A 时打开 B，先告诉用户 A 的结果", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  const A = "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE";
  const B = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI";
  state.previews.push(
    {
      status: 200,
      body: { team_name: "Nordwind 外贸", status: "can_join", deletes_current_team: false },
    },
    {
      status: 200,
      body: { team_name: "Südwind GmbH", status: "can_join", deletes_current_team: false },
    },
  );
  await stub(page, state);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const accepted: string[] = [];
  await page.route("**/api/v1/invites/accept", async (route) => {
    accepted.push(route.request().postData() ?? "");
    await gate;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ team_name: "Nordwind 外贸", status: "joined" }),
    });
  });
  await page.goto(`/join#t=${A}`);
  const heading = page.getByRole("heading", { name: "加入“Nordwind 外贸”？" });
  await expect(heading).toBeFocused();
  await expect(page).toHaveTitle("加入“Nordwind 外贸” · 展会线索助手");
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await page.evaluate((token) => (window.location.hash = `t=${token}`), B);
  await expect(page.getByText("正在核对邀请链接…")).toBeVisible();
  release();
  await expect(page.getByText("你已加入“Nordwind 外贸”。")).toBeVisible();
  await expect(page.getByRole("heading", { name: "加入“Südwind GmbH”？" })).toBeFocused();
  await shoot20(page, "15-join-d4-joined");
  // 不经点击不加入 B：接受只有点 A 时那一次。
  expect(accepted).toHaveLength(1);
  expect(accepted[0]).toContain(A);
});

/*
 * EA-20 视觉验收（Designer 2026-12-23，PR #46 074c2b3）的三处必改：
 * (1) 登录、注册表单不用浏览器原生的英文气泡；(2) 横屏内容超出时面板打开焦点在“关闭”上；
 * (3) 切换面板里的长展会名最多两行、省略号，“当前”留在右边，副标题一行。
 */
test("EA-20 视觉验收 1：登录和注册表单用字段级中文出错，不用浏览器气泡", async ({ page }) => {
  await stub(page, backend(), false);
  for (const path of ["/login", "/register"] as const) {
    await page.goto(path);
    const form = page.locator("form");
    expect(await form.evaluate((el) => (el as HTMLFormElement).noValidate)).toBe(true);
    const submit = page.getByRole("button", {
      name: path === "/login" ? "登录" : "注册",
      exact: true,
    });
    await submit.click();
    const email = page.getByLabel("邮箱", { exact: true });
    await expect(email).toBeFocused();
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByText("请填写邮箱")).toBeVisible();
    await expect(page.getByText("请填写密码")).toBeVisible();
    // 浏览器原生校验没有触发：输入框没有 validationMessage 被显示（noValidate），也没有英文文字。
    await expect(page.getByText(/Please fill/)).toHaveCount(0);
    expect(await page.locator("[data-field-error-icon]").count()).toBe(2);
    await shoot20(page, `16-${path.slice(1)}-errors`);
    // 输入时重新校验：改对后马上去掉；失去焦点不动。
    await email.fill("lena");
    await expect(page.getByText("请填写完整的邮箱地址，例如 name@example.com")).toBeVisible();
    await email.blur();
    await expect(page.getByText("请填写完整的邮箱地址，例如 name@example.com")).toBeVisible();
    await email.fill("lena@example.test");
    await expect(email).not.toHaveAttribute("aria-invalid", "true");
    if (path === "/register") {
      await page.getByLabel("密码", { exact: true }).fill("short");
      await expect(page.getByText("密码至少 8 个字符")).toBeVisible();
    }
  }
});

for (const viewport of [{ width: 640, height: 360 }, { width: 740, height: 360 }, ...VIEWPORTS]) {
  test(`EA-20 视觉验收 2：${viewport.width}×${viewport.height} 内容超出时，面板打开焦点在“关闭”上`, async ({
    page,
  }) => {
    const many = Array.from({ length: 12 }, (_, i) =>
      exhibition(
        `e1a0c0de-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
        `展会 ${i + 1}`,
        "Europe/Berlin",
        "2026-04-01",
        "2026-04-03",
      ),
    );
    const state = backend({
      last: FRANKFURT,
      exhibitions: [
        exhibition(FRANKFURT, "法兰克福春季家居展", "Europe/Berlin", "2026-03-11", "2026-03-14"),
        ...many,
      ],
    });
    await stub(page, state);
    await page.setViewportSize(viewport);
    await page.goto("/record");
    const top = page.getByRole("button", { name: /当前展会：法兰克福春季家居展/ });
    await top.focus();
    await page.keyboard.press("Enter");
    const sheet = page.getByRole("dialog", { name: "切换展会" });
    await expect(sheet).toBeVisible();
    // 内容确实超出（滚动区可滚动），焦点仍在“关闭”上，不在滚动区本身。
    const scroller = sheet.locator("[data-sheet-body]");
    expect(await scroller.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await expect(sheet.getByRole("button", { name: "关闭" })).toBeFocused();
    // Tab 不会停在滚动区上。
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe("BUTTON");
    await page.keyboard.press("Shift+Tab");
    await expect(sheet.getByRole("button", { name: "关闭" })).toBeFocused();
    if (process.env.SHELL_SCREENSHOTS === "1")
      await page.screenshot({
        path: `${EA20_DIR}/17-sheet-landscape-focus-${viewport.width}x${viewport.height}.png`,
      });
  });
}

test("EA-20 视觉验收 3：切换面板里的长展会名最多两行、省略号，“当前”留在右边，不溢出", async ({
  page,
}) => {
  const longChinese =
    "2026 年法兰克福国际春季消费品博览会暨家居用品、礼品与室内装饰专业采购洽谈会（第二届）";
  const longWord = "A".repeat(57);
  const state = backend({
    last: FRANKFURT,
    exhibitions: [
      exhibition(FRANKFURT, longChinese, "Europe/Berlin", "2026-03-11", "2026-03-14"),
      exhibition(PARIS, longWord, "Europe/Paris", "2026-09-12", "2026-09-15"),
    ],
  });
  await stub(page, state);
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await page.goto("/record");
    await page.getByRole("button", { name: /当前展会：/ }).click();
    const sheet = page.getByRole("dialog", { name: "切换展会" });
    const rows = sheet.getByRole("list").getByRole("button");
    await expect(rows).toHaveCount(2);
    for (const row of await rows.all()) {
      const box = (await row.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      // 展会名最多两行。
      const lines = await row.locator("span.line-clamp-2").evaluate((el) => {
        const lh = parseFloat(getComputedStyle(el).lineHeight);
        return Math.round(el.getBoundingClientRect().height / lh);
      });
      expect(lines).toBeLessThanOrEqual(2);
    }
    const current = sheet.getByText("当前", { exact: true });
    const currentBox = (await current.boundingBox())!;
    expect(currentBox.x + currentBox.width).toBeLessThanOrEqual(viewport.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    if (process.env.SHELL_SCREENSHOTS === "1")
      await page.screenshot({
        path: `${EA20_DIR}/18-switcher-long-names-${viewport.width}x${viewport.height}.png`,
      });
    await sheet.getByRole("button", { name: "关闭" }).click();
  }
});

test("EA-20 D4 提示条（FloatingToast 不自动消失的变体）：A 被拒绝时“没有加入 A”加原因和“知道了”", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  const A = "QUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUE";
  const B = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI";
  state.previews.push(
    {
      status: 200,
      body: { team_name: "Nordwind 外贸", status: "can_join", deletes_current_team: false },
    },
    {
      status: 200,
      body: { team_name: "Südwind GmbH", status: "can_join", deletes_current_team: false },
    },
  );
  await stub(page, state);
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/v1/invites/accept", async (route) => {
    await gate;
    await route.fulfill({
      status: 409,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: "HAS_CUSTOMER_DATA", message: "x", details: { team_name: "Nordwind 外贸" } },
      }),
    });
  });
  await page.goto(`/join#t=${A}`);
  await expect(page.getByRole("heading", { name: "加入“Nordwind 外贸”？" })).toBeVisible();
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await page.evaluate((token) => (window.location.hash = `t=${token}`), B);
  release();
  const toast = page.getByRole("status").filter({ hasText: "没有加入“Nordwind 外贸”。" });
  await expect(toast).toContainText("你现在的团队里还有客户资料或记录。");
  await expect(page.getByRole("heading", { name: "加入“Südwind GmbH”？" })).toBeVisible();
  // 浮在操作栏上方，不盖住“加入”。
  const [toastBox, barBox] = [
    await toast.boundingBox(),
    await page.getByRole("region", { name: "加入团队" }).boundingBox(),
  ];
  expect(toastBox!.y + toastBox!.height).toBeLessThanOrEqual(barBox!.y);
  await page.waitForTimeout(4500);
  await expect(toast).toBeVisible(); // 不自动消失
  await shoot20(page, "19-join-d4-refused-toast");
  await toast.getByRole("button", { name: "知道了" }).click();
  await expect(toast).toHaveCount(0);
});

/*
 * EA-20 C 组 F2（通用验收 E10 第 1 条）：登录、注册、找回密码、设置新密码页的尺寸。
 * 文字至少 13px，输入框 16px（iPhone 不放大），可点区域（链接、按钮、输入框）至少 44px 高。
 * SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/ea-20-c-review/。
 */
const EA20C_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-20-c-review");

async function shoot20c(page: Page, name: string, prepare?: () => Promise<void>) {
  if (process.env.SHELL_SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await prepare?.();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: `${EA20C_DIR}/${name}-${viewport.width}x${viewport.height}.png`,
    });
  }
  if (original) await page.setViewportSize(original);
}

// EA-SEC-06：设置新密码只在本标签页刚输对过找回密码的验证码时显示表单；旧链接只显示说明。
for (const path of [
  "/login",
  "/register",
  "/forgot-password",
  "/reset-password",
  "/auth/callback",
] as const) {
  test(`EA-20 F2：${path} 文字 ≥13px、输入框 16px、可点区域 ≥44px`, async ({ page }) => {
    const resetting = path === "/reset-password";
    await stub(page, backend(), resetting);
    if (resetting)
      await page.addInitScript(
        ([userId, at]) =>
          sessionStorage.setItem("recovery-verified", JSON.stringify({ userId, at })),
        [USER_ID, NOW.getTime()] as const,
      );
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      if (resetting) await expect(page.getByLabel("新密码", { exact: true })).toBeVisible();
      const facts = await page.evaluate(() => {
        const visible = (el: Element) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        };
        const small: string[] = [];
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const el = node.parentElement;
          if (!el || !node.textContent?.trim() || !visible(el)) continue;
          if (el.closest("[aria-hidden='true'], script, style, nextjs-portal")) continue;
          const size = parseFloat(getComputedStyle(el).fontSize);
          if (size < 13) small.push(`${node.textContent.trim().slice(0, 20)}:${size}`);
        }
        const inputs = [...document.querySelectorAll("main input")].map(
          (el) =>
            `${parseFloat(getComputedStyle(el).fontSize)}/${Math.round(el.getBoundingClientRect().height)}`,
        );
        const targets = [...document.querySelectorAll("main a, main button, header a")]
          .filter(visible)
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { text: el.textContent?.trim(), h: r.height, w: r.width };
          })
          .filter((t) => t.h < 44 || t.w < 44);
        return { small, inputs, targets };
      });
      expect(facts.small).toEqual([]);
      for (const input of facts.inputs) {
        const [size, height] = input.split("/").map(Number);
        expect(size).toBeGreaterThanOrEqual(16);
        expect(height).toBeGreaterThanOrEqual(44);
      }
      expect(facts.targets).toEqual([]);
    }
    await shoot20c(page, `01-auth${path.replaceAll("/", "-")}`);
  });
}

/*
 * EA-20 C17：删除客户在详情页“更多操作”里（样稿 11-06），确认面板（Designer 2026-12-23 文案）
 * 打开时读 GET /leads/{id}/delete-summary。截图写到 docs/ux/screenshots/ea-20-c-review/。
 */
async function stubLeadForDelete(
  page: Page,
  options: { canDelete?: boolean; summary?: unknown; summaryStatus?: number } = {},
) {
  const deleted: string[] = [];
  await page.route(`**/api/v1/leads/${LEAD_ID}`, (route) => {
    if (route.request().method() === "DELETE") {
      deleted.push(route.request().url());
      return route.fulfill({ status: 204, body: "" });
    }
    return json(route, {
      ...lead(),
      can_delete: options.canDelete ?? true,
      confirmed_data: {
        contact_name: "Lena Vogt",
        company: "Nordwind Trading",
        country: "Germany",
      },
    });
  });
  await page.route(`**/api/v1/leads/${LEAD_ID}/delete-summary`, (route) =>
    json(
      route,
      options.summary ?? {
        record_count: 5,
        others_record_count: 2,
        other_recorder_count: 2,
        other_recorders: ["王小雨", "李强"],
      },
      options.summaryStatus ?? 200,
    ),
  );
  return deleted;
}

test("EA-20 C17：“更多操作”里删除这位客户，确认面板写记录数、别人录的和随手记；确认后才删除，回到列表", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  const deleted = await stubLeadForDelete(page);
  await page.goto(`/leads/${LEAD_ID}`);
  const more = page.getByRole("region", { name: "更多操作" });
  const row = more.getByRole("button", { name: "删除这位客户" });
  await expect(row).toBeVisible();
  expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(56);
  await shoot20c(page, "02-detail-more-actions", () =>
    page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)),
  );
  await row.click();
  const sheet = page.getByRole("dialog", { name: "删除 Lena Vogt？" });
  await expect(sheet).toContainText("这位客户的资料和 5 条记录会一起删除，不能恢复。");
  await expect(sheet).toContainText(
    "从随手记分配来的记录，原文还留在录入人各自的展会记录里，不会回到“待处理”。",
  );
  await expect(sheet.getByRole("status").filter({ hasText: "其中 2 条是别人录的" })).toContainText(
    "录入人：王小雨、李强。",
  );
  await expect(sheet.getByRole("button", { name: "关闭" })).toBeFocused();
  // 360×640 下两句正文、黄色提醒和两个按钮都在面板里，没有横向溢出。
  await noHorizontalOverflow(page);
  await shoot20c(page, "03-delete-sheet-others");
  expect(deleted).toEqual([]); // 打开面板不删除
  // “先不删除”：关上面板，焦点回到那一行。
  await sheet.getByRole("button", { name: "先不删除" }).click();
  await expect(sheet).toBeHidden();
  await expect(row).toBeFocused();
  expect(deleted).toEqual([]);
  await row.click();
  await sheet.getByRole("button", { name: "仍然删除" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("status").filter({ hasText: "已删除 Lena Vogt" })).toBeVisible();
  expect(deleted).toHaveLength(1);
  await shoot20c(page, "05-deleted-toast");
});

test("EA-20 C17：没有别人的记录时主操作“删除客户”；读取失败写原因和“重新读取”；没有权限时那一行变灰", async ({
  page,
}) => {
  const state = backend({ last: FRANKFURT });
  await stub(page, state);
  await stubLeadForDelete(page, {
    summary: {
      record_count: 1,
      others_record_count: 0,
      other_recorder_count: 0,
      other_recorders: [],
    },
  });
  await page.goto(`/leads/${LEAD_ID}`);
  await page.getByRole("button", { name: "删除这位客户" }).click();
  const sheet = page.getByRole("dialog", { name: "删除 Lena Vogt？" });
  await expect(sheet.getByRole("button", { name: "删除客户", exact: true })).toBeEnabled();
  await expect(sheet).not.toContainText("别人录的");
  // 主按钮从禁用（读取中）变成可用有颜色过渡：等过渡结束再截图（Designer PR #50 复核）。
  await shoot20c(page, "04-delete-sheet-own", () =>
    sheet
      .getByRole("button", { name: "删除客户", exact: true })
      .evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)).then(() => {})),
  );
  await sheet.getByRole("button", { name: "关闭" }).click();

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await stub(page, state);
  await stubLeadForDelete(page, {
    summaryStatus: 503,
    summary: { error: { code: "X", message: "x" } },
  });
  await page.reload();
  await page.getByRole("button", { name: "删除这位客户" }).click();
  const failed = page.getByRole("dialog");
  await expect(failed.getByRole("alert")).toContainText("读取不到这位客户的记录情况。");
  await expect(failed.getByRole("button", { name: "重新读取" })).toBeVisible();
  await expect(failed.getByRole("button", { name: "删除客户", exact: true })).toBeDisabled();
  await shoot20c(page, "06-delete-sheet-read-failed");
  await failed.getByRole("button", { name: "关闭" }).click();

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await stub(page, state);
  await stubLeadForDelete(page, { canDelete: false });
  await page.reload();
  const more = page.getByRole("region", { name: "更多操作" });
  await expect(more.getByRole("button", { name: "删除这位客户" })).toHaveCount(0);
  await expect(more).toContainText("只有录入人或管理员");
  await shoot20c(page, "07-detail-cannot-delete", () =>
    page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)),
  );
});

/*
 * EA-SEC-06：找回密码和注册确认改用验证码（样稿 26，15-15、15-16）。
 * Auth 服务是替身，只看每一屏的文案、布局和可点区域；真实服务在 auth-codes.spec.ts。
 * SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/ea-sec-06-review/，编号与样稿相同。
 */
const SEC06_DIR = "../../docs/ux/screenshots/ea-sec-06-review";
type AuthAnswer = "ok" | "hang" | "abort" | { status: number; code: string };

async function stubAuth(page: Page) {
  const answers: Record<"send" | "verify" | "password" | "login", AuthAnswer> = {
    send: "ok",
    verify: "ok",
    password: "ok",
    login: "ok",
  };
  const user = {
    id: USER_ID,
    aud: "authenticated",
    role: "authenticated",
    email: "name@example.com",
    app_metadata: {},
    user_metadata: {},
    identities: [],
  };
  await page.route("http://127.0.0.1:54399/auth/v1/**", async (route) => {
    const what = new URL(route.request().url()).pathname.split("/").pop();
    const kind =
      what === "verify"
        ? "verify"
        : what === "user"
          ? "password"
          : what === "token"
            ? "login"
            : "send";
    const next = answers[kind];
    if (next === "hang") return;
    if (next === "abort") return route.abort("internetdisconnected");
    if (next !== "ok")
      return json(route, { code: next.status, error_code: next.code, msg: "x" }, next.status);
    if (kind === "verify")
      return json(route, {
        access_token: fakeJwt(),
        refresh_token: "shell-refresh",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400,
        user,
      });
    return json(route, what === "signup" || kind === "password" ? user : {});
  });
  return answers;
}

/** 每一屏在两个视口里：没有横向滚动，按钮和链接至少 44px；需要时截图。 */
async function checkAuthScreen(page: Page, name: string) {
  const original = page.viewportSize();
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await noHorizontalOverflow(page);
    const small = await page.evaluate(() =>
      [...document.querySelectorAll("main a, main button")]
        .map((el) => ({ text: el.textContent, box: el.getBoundingClientRect() }))
        .filter(({ box }) => box.width > 0 && (box.height < 44 || box.width < 44))
        .map(({ text }) => text),
    );
    // 26-18 是记录首页，可点区域由 EA-16、EA-17 的用例管
    if (!page.url().endsWith("/record")) expect(small, name).toEqual([]);
    if (process.env.SHELL_SCREENSHOTS !== "1") continue;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: `${SEC06_DIR}/${name}-${viewport.width}x${viewport.height}.png`,
    });
  }
  if (original) await page.setViewportSize(original);
}

const authField = (page: Page, name: string) => page.getByLabel(name, { exact: true });
const pressAuth = (page: Page, name: string | RegExp) =>
  page.getByRole("button", { name, exact: typeof name === "string" }).click();
/** 时间固定不走，倒计时停在 60；要等过 60 秒时把时间往后拨。 */
const skipMinute = async (page: Page, minutes = 1) => {
  await page.clock.setFixedTime(new Date(NOW.getTime() + minutes * 61_000));
  await expect(page.getByRole("button", { name: "重新发送", exact: true })).toBeEnabled();
};

test("EA-SEC-06 找回密码：26-01 至 26-13 各屏", async ({ page }) => {
  await stub(page, backend(), false);
  const auth = await stubAuth(page);
  await page.goto("/forgot-password");
  await expect(page.getByRole("heading", { name: "找回密码" })).toBeVisible();
  await checkAuthScreen(page, "26-01-forgot");
  await authField(page, "邮箱").fill("name@example");
  await pressAuth(page, "发送验证码");
  await expect(page.getByText("请填写完整的邮箱地址，例如 name@example.com")).toBeVisible();
  await checkAuthScreen(page, "26-02-forgot-invalid");
  await authField(page, "邮箱").fill("name@example.com");
  auth.send = "abort";
  await pressAuth(page, "发送验证码");
  await expect(page.getByText("没能确认邮件有没有发出")).toBeVisible();
  await checkAuthScreen(page, "26-04-forgot-failed");
  auth.send = "hang";
  await pressAuth(page, "发送验证码");
  await expect(page.getByRole("button", { name: "正在发送" })).toBeVisible();
  await checkAuthScreen(page, "26-03-forgot-sending");

  await page.reload();
  auth.send = "ok";
  await authField(page, "邮箱").fill("name@example.com");
  await pressAuth(page, "发送验证码");
  await expect(page.getByRole("heading", { name: "输入验证码" })).toBeVisible();
  await checkAuthScreen(page, "26-05-code");
  await pressAuth(page, "邮箱填错了，改一下");
  await pressAuth(page, "发送验证码");
  await expect(page.getByText(/^刚发过一封/)).toBeVisible();
  await checkAuthScreen(page, "26-06-code-recent");
  // 数到 0：横幅只换字，“重新发送”不从手指下面跳走（Designer 2026-12-25）
  const resendTops = async () => {
    const tops: number[] = [];
    for (const viewport of VIEWPORTS) {
      await page.setViewportSize(viewport);
      const box = await page.getByRole("button", { name: /^重新发送/ }).boundingBox();
      tops.push(Math.round(box!.y));
    }
    return tops;
  };
  const before = await resendTops();
  await skipMinute(page);
  await expect(page.getByText("刚发过一封，请用那封里的验证码。现在可以重新发送。")).toBeVisible();
  expect(await resendTops()).toEqual(before);
  await checkAuthScreen(page, "26-06b-code-recent-ready");
  await authField(page, "验证码").fill("4821");
  await pressAuth(page, "下一步");
  await expect(page.getByText("请填写邮件里的 6 位数字")).toBeVisible();
  await checkAuthScreen(page, "26-07-code-short");
  await authField(page, "验证码").fill("482160");
  auth.verify = { status: 403, code: "otp_expired" };
  await pressAuth(page, "下一步");
  await expect(page.getByText(/^验证码不对/)).toBeVisible();
  await checkAuthScreen(page, "26-09-code-wrong");
  auth.verify = { status: 429, code: "over_request_rate_limit" };
  await pressAuth(page, "下一步");
  await expect(page.getByText("试得太频繁了")).toBeVisible();
  await checkAuthScreen(page, "26-10-code-too-many");
  auth.verify = "abort";
  await pressAuth(page, "下一步");
  await expect(page.getByText("没能确认验证码")).toBeVisible();
  await checkAuthScreen(page, "26-11-code-failed");
  auth.send = "abort";
  await pressAuth(page, "重新发送");
  await expect(page.getByText("没能确认邮件有没有发出")).toBeVisible();
  await checkAuthScreen(page, "26-13-resend-failed");
  auth.verify = "hang";
  await pressAuth(page, "下一步");
  await expect(page.getByRole("button", { name: "正在验证" })).toBeVisible();
  await checkAuthScreen(page, "26-08-code-verifying");

  await page.reload();
  auth.send = "ok";
  await authField(page, "邮箱").fill(
    "wang.xiaoyu.frankfurt-spring-fair@nordwind-haus-garten-export.example.com",
  );
  await pressAuth(page, "发送验证码");
  await expect(page.getByRole("heading", { name: "输入验证码" })).toBeVisible();
  await skipMinute(page, 2);
  await pressAuth(page, "重新发送");
  await expect(page.getByText(/^已重新发送/)).toBeVisible();
  await checkAuthScreen(page, "26-12-resent-long-email");
});

test("EA-SEC-06 设置新密码：26-14 至 26-18、旧链接 26-22", async ({ page }) => {
  await stub(page, backend(), false);
  const auth = await stubAuth(page);
  await page.goto("/forgot-password");
  await authField(page, "邮箱").fill("name@example.com");
  await pressAuth(page, "发送验证码");
  await authField(page, "验证码").fill("482160");
  await pressAuth(page, "下一步");
  await expect(authField(page, "新密码")).toBeVisible();
  await checkAuthScreen(page, "26-14-set-password");
  await authField(page, "新密码").fill("123456");
  await authField(page, "再输一次新密码").fill("1234567");
  await pressAuth(page, "保存新密码");
  await expect(page.getByText("两次输入的密码不一样")).toBeVisible();
  await checkAuthScreen(page, "26-15-set-password-invalid");
  await authField(page, "新密码").fill("example-pass");
  await authField(page, "再输一次新密码").fill("example-pass");
  auth.password = "abort";
  await pressAuth(page, "保存新密码");
  await expect(page.getByText("没能确认密码有没有改成")).toBeVisible();
  await checkAuthScreen(page, "26-17-set-password-failed");
  auth.password = "hang";
  await pressAuth(page, "保存新密码");
  await expect(page.getByRole("button", { name: "正在保存" })).toBeVisible();
  await checkAuthScreen(page, "26-16-set-password-saving");
  await page.reload();
  auth.password = "ok";
  await authField(page, "新密码").fill("example-pass");
  await authField(page, "再输一次新密码").fill("example-pass");
  await pressAuth(page, "保存新密码");
  await page.waitForURL(/\/record$/);
  await expect(page.getByText("密码已经改好")).toBeVisible();
  await checkAuthScreen(page, "26-18-password-changed");

  await page.goto("/reset-password?token=abc&type=recovery");
  await expect(page.getByRole("heading", { name: "这个链接不再使用" })).toBeVisible();
  await expect(page.getByRole("link", { name: "重新获取验证码" })).toBeVisible();
  await checkAuthScreen(page, "26-22-old-recovery-link");
});

test("EA-SEC-06 注册确认：26-19 至 26-21、26-23", async ({ page }) => {
  await stub(page, backend(), false);
  const auth = await stubAuth(page);
  await page.goto("/auth/callback");
  await expect(page.getByRole("heading", { name: "这个链接不再使用" })).toBeVisible();
  await checkAuthScreen(page, "26-21-old-signup-link");

  await page.goto("/login");
  await authField(page, "邮箱").fill("name@example.com");
  await authField(page, "密码").fill("example-pass");
  auth.login = { status: 400, code: "email_not_confirmed" };
  await pressAuth(page, "登录");
  await expect(page.getByText("这个邮箱还没确认")).toBeVisible();
  await checkAuthScreen(page, "26-19-login-unconfirmed");

  await page.goto("/register");
  await authField(page, "邮箱").fill("name@example.com");
  await authField(page, "密码").fill("example-pass");
  await pressAuth(page, "注册");
  await expect(page.getByRole("heading", { name: "输入验证码" })).toBeVisible();
  await checkAuthScreen(page, "26-20-signup-code");
  await authField(page, "验证码").fill("482160");
  auth.password = "abort";
  await pressAuth(page, "下一步");
  await expect(page.getByText("邮箱已确认，密码还没设好")).toBeVisible();
  await checkAuthScreen(page, "26-23-password-not-set");
  auth.password = "hang";
  await pressAuth(page, "再试一次");
  await expect(page.getByRole("button", { name: "正在设置…" })).toBeVisible();
});

test("EA-SEC-06 从邀请来的注册：15-15、15-16", async ({ page }) => {
  await stub(page, backend(), false);
  const auth = await stubAuth(page);
  await page.goto("/join#t=shell-invite-token");
  await page.getByRole("link", { name: "还没有账号，先注册" }).click();
  await authField(page, "邮箱").fill("name@example.com");
  await authField(page, "密码").fill("example-pass");
  await pressAuth(page, "注册");
  await page.waitForURL(/\/join$/);
  await expect(page.getByRole("heading", { name: "输入验证码" })).toBeVisible();
  await checkAuthScreen(page, "15-15-join-code");
  await pressAuth(page, "邮箱填错了，改一下");
  await expect(authField(page, "邮箱")).toHaveValue("name@example.com");
  await authField(page, "邮箱").fill(
    "wang.xiaoyu.frankfurt-spring-fair@nordwind-haus-garten-export.example.com",
  );
  await authField(page, "密码").fill("example-pass");
  await pressAuth(page, "注册");
  await page.waitForURL(/\/join$/);
  await skipMinute(page);
  auth.verify = { status: 403, code: "otp_expired" };
  await authField(page, "验证码").fill("482160");
  await pressAuth(page, "下一步");
  await expect(page.getByText(/^验证码不对/)).toBeVisible();
  await checkAuthScreen(page, "15-16-join-code-wrong");
});

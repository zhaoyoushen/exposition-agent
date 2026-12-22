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
      // supabase-js 的默认存储键：sb-<Supabase 地址主机名第一段>-auth-token。
      if (!sessionStorage.getItem("shell-signed-out"))
        localStorage.setItem("sb-127-auth-token", value);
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
  if (p === "/me")
    return json(route, {
      user_id: USER_ID,
      display_name: "Lena",
      role: "admin",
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
    return json(route, { items: [lead()], next_offset: null });
  if (/^\/exhibitions\/[^/]+\/conversation$/.test(p))
    return json(route, { id: "c0000000-0000-4000-8000-000000000001", messages: [] });
  if (p === `/leads/${LEAD_ID}`) return json(route, lead());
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
    draft: null,
    messages: [
      {
        id: "m0000000-0000-4000-8000-000000000001",
        client_message_id: "m0000000-0000-4000-8000-000000000002",
        content: "客户对棉布袋感兴趣，要报价。",
        recorded_at: "2026-03-12T09:14:00Z",
        sequence: 1,
      },
    ],
    older_messages_before: null,
    runs: [],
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
  await expect(page.getByRole("region", { name: "展会公共记录" })).toBeVisible();
  await expectBottomBar(page, nav);
  await noHorizontalOverflow(page);
  const axe = await new AxeBuilder({ page }).include("header").include("nav").analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  await shoot(page, "02-record");

  await nav.getByRole("link", { name: "待处理" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(nav.getByRole("link", { name: "待处理" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "这里会出现需要你处理的记录" })).toBeVisible();
  await expectBottomBar(page, nav);
  await shoot(page, "03-inbox");

  await nav.getByRole("link", { name: "客户" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("region", { name: "客户记录" })).toBeVisible();
  await noHorizontalOverflow(page);
  await shoot(page, "04-leads");

  await nav.getByRole("link", { name: "我的" }).click();
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByText("Lena 的团队 · 管理员")).toBeVisible();
  await expect(page.getByLabel("公司介绍")).toHaveValue("出口棉布袋");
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
    "2026-09-12 – 2026-09-15",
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
  expect(state.created).toEqual([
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
  await shoot(page, "10-no-exhibition");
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
  await expect(page.getByRole("heading", { name: "先建一个展会" })).toBeVisible();
  await shoot(page, "12-no-current-with-exhibitions");
  await top.click();
  await expect(page.getByRole("dialog", { name: "切换展会" })).toBeVisible();
});

test("读取失败时顶部条说“没有读取到展会”，不可点，页面只显示错误", async ({ page }) => {
  await stub(page, backend());
  await page.route("**/api/v1/me", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  );
  await page.goto("/record");
  await expect(page.getByRole("banner")).toContainText("没有读取到展会");
  await expect(page.getByRole("banner")).not.toContainText("还没有当前展会");
  await expect(page.getByRole("banner").getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "重新读取" })).toBeVisible();
  await expect(page.getByText("正在读取")).toHaveCount(0);
  await shoot(page, "13-load-failed");
});

/**
 * 用 Tab 走过页面上所有可聚焦控件，每一个都不能被顶部条或底部栏盖住（Designer M3）。
 * 依据：外壳按栏高在文档上设置了 scroll-padding，浏览器移动焦点时会把控件滚到栏外。
 */
async function tabThroughVisible(page: Page, bottomBar: string, last: string) {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator("body").focus();
  const hidden: string[] = [];
  for (let step = 0; step < 60; step++) {
    await page.keyboard.press("Tab");
    const info = await page.evaluate((barSelector) => {
      const element = document.activeElement as HTMLElement | null;
      const bar = document.querySelector(barSelector);
      const header = document.querySelector("header");
      if (!element || !bar || !header) return null;
      const rect = element.getBoundingClientRect();
      const inBar = bar.contains(element) || header.contains(element);
      const topLimit = header.getBoundingClientRect().bottom;
      const bottomLimit = bar.getBoundingClientRect().top;
      return {
        name: (
          element.getAttribute("aria-label") ||
          element.textContent ||
          element.getAttribute("name") ||
          element.tagName
        ).trim(),
        covered: !inBar && (rect.top < topLimit - 1 || rect.bottom > bottomLimit + 1),
      };
    }, bottomBar);
    if (!info) continue;
    if (info.covered) hidden.push(info.name);
    if (info.name === last) return hidden;
  }
  throw new Error(`没有 Tab 到“${last}”`);
}

test("键盘焦点不被顶部条和底部栏盖住（360×640）", async ({ page }) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.goto("/me");
  await expect(page.getByLabel("产品与常用术语")).toBeVisible();
  expect(await tabThroughVisible(page, 'nav[aria-label="主导航"]', "退出登录")).toEqual([]);
  await page.goto("/me/exhibitions/new");
  await expect(page.getByLabel("展会名称")).toBeVisible();
  expect(await tabThroughVisible(page, 'section[aria-label="新建展会操作"]', "创建展会")).toEqual(
    [],
  );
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

/**
 * 架构师验收第 8 点（tokens.md §7.6）：每个外壳页面聚焦第一个和最后一个可聚焦控件，
 * 两者都不能和顶部栏或底部栏重叠。栏取 AppPage 容器的第一个和最后一个子元素。
 */
test("每个外壳页面的第一个和最后一个可聚焦控件都不被栏挡住（360×640）", async ({ page }) => {
  await stub(page, backend({ last: FRANKFURT }));
  await page.setViewportSize({ width: 360, height: 640 });
  for (const url of [
    "/record",
    "/inbox",
    "/leads",
    "/me",
    "/me/exhibitions",
    "/me/exhibitions/new",
    `/me/exhibitions/${FRANKFURT}`,
    `/leads/${LEAD_ID}`,
  ]) {
    await page.goto(url);
    await expect(page.locator("main").getByRole("heading").first()).toBeVisible();
    await page.waitForLoadState("networkidle");
    const controls = page.locator(
      "main :is(a[href], button, input, select, textarea, summary):not([disabled]):visible",
    );
    const count = await controls.count();
    // /inbox 的正文只有说明文字，没有可聚焦控件。
    if (url !== "/inbox") expect(count, url).toBeGreaterThan(0);
    for (const index of count ? [0, count - 1] : []) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await controls.nth(index).focus();
      const overlap = await controls.nth(index).evaluate((element) => {
        const main = element.closest("main")!;
        const shell = main.parentElement!;
        const rect = element.getBoundingClientRect();
        const top = main.previousElementSibling?.getBoundingClientRect().bottom ?? 0;
        const bottom = main.nextElementSibling?.getBoundingClientRect().top ?? innerHeight;
        return {
          hidden: rect.top < top - 1 || rect.bottom > bottom + 1,
          name: (element.textContent || element.getAttribute("name") || element.tagName).trim(),
          tall: rect.height > bottom - top,
          shellOk: shell.className.includes("min-h-dvh"),
        };
      });
      // 比可视区域还高的控件（例如长文本框）不可能完整露出，跳过。
      if (!overlap.tall) expect(overlap.hidden, `${url} 的“${overlap.name}”被栏挡住`).toBe(false);
      expect(overlap.shellOk).toBe(true);
    }
  }
});

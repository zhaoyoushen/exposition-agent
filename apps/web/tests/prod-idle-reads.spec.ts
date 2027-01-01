import { expect, test, type Browser, type Page } from "./support/test";
import { FAIR, json, stub } from "./support/shell-stub";

/*
 * 打开以后放着不动，不能重复读接口（EA-FIX-01，QA 的标准：打开 5 秒后起数 30 秒）。
 * 必须对生产构建运行（playwright.prod.config.ts）：压缩以后 hook 的函数参数会变成每次渲染都不同，
 * 开发服务器和单元测试看不出来。60 秒的定时读取落在这段时间之外，所以应该一次请求都没有。
 * 几个页面各开一个独立的浏览器环境，同时放着，省时间。
 */
const SETTLE_MS = 5_000;
const IDLE_MS = 30_000;
const LEAD = "1ead0000-0000-4000-8000-000000000001";
const FAIR_B = "e1a0c0de-0000-4000-8000-00000000000b";
const TABS = { 首页: "/record", 待处理: "/inbox", 客户列表: "/leads", 我的: "/me" };
const PAGES = { ...TABS, 客户详情: `/leads/${LEAD}` };

type Server = {
  /** 这些接口先回 503，直到改成 false。 */
  shellDown: boolean;
  summaryDown: boolean;
  calls: string[];
  /** 答成功的 `/summary`，按展会。 */
  answered: string[];
};

const exhibition = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: "2026-03-14",
  default_owner_name: null,
  can_edit: true,
});

async function open(browser: Browser, url: string, delay: number, server: Server): Promise<Page> {
  const context = await browser.newContext(test.info().project.use);
  const page = await context.newPage();
  await stub(page, async (route, _method, p) => {
    server.calls.push(p.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ":id"));
    await new Promise((resolve) => setTimeout(resolve, delay));
    const fair = p.split("/")[2];
    if (server.shellDown && ["/me", "/profile", "/exhibitions"].includes(p))
      return route.fulfill({ status: 503, body: "" });
    if (p === "/exhibitions")
      return json(route, {
        items: [exhibition(FAIR, "法兰克福春季家居展"), exhibition(FAIR_B, "科隆五金展")],
        next_offset: null,
      });
    if (/^\/exhibitions\/[^/]+\/summary$/.test(p)) {
      if (server.summaryDown) return route.fulfill({ status: 503, body: "" });
      server.answered.push(fair);
      return json(route, { recorded_today: 3, needs_action: 2, confirmed: 1 });
    }
    if (p === "/me/pending")
      return json(route, {
        retry: [],
        review: [],
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: 2,
        exhibition_timezone: "Europe/Berlin",
      });
    if (/^\/exhibitions\/[^/]+\/leads$/.test(p))
      return json(route, {
        items: [],
        next_offset: null,
        exhibition_timezone: "Europe/Berlin",
        counts: { pending: 0 },
      });
    if (p === `/leads/${LEAD}`)
      return json(route, {
        id: LEAD,
        exhibition_id: FAIR,
        exhibition_name: "法兰克福春季家居展",
        exhibition_timezone: "Europe/Berlin",
        conversation_id: "c0000000-0000-4000-8000-0000000000bb",
        version: 0,
        confirmed_data: null,
        recorder_name: "王小雨",
        first_captured_at: "2026-03-12T09:14:00Z",
        can_delete: true,
        draft: null,
        older_messages_before: null,
        messages: [],
        processing: {
          state: "idle",
          count: 0,
          run_id: null,
          error_code: null,
          failure_kind: null,
          has_pending_draft: false,
        },
      });
    return false;
  });
  await page.goto(url);
  return page;
}

/** 从现在起 5 秒后开始，数 30 秒里每个接口的请求数。 */
async function idle(page: Page, server: Server): Promise<Record<string, number>> {
  await page.waitForTimeout(SETTLE_MS);
  // 后台的页面本来就不读：不是可见的就等于没有检查。
  expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
  const from = server.calls.length;
  await page.waitForTimeout(IDLE_MS);
  const counts: Record<string, number> = {};
  for (const call of server.calls.slice(from)) counts[call] = (counts[call] ?? 0) + 1;
  return counts;
}

type Case = (page: Page, server: Server) => Promise<void>;

async function check(
  browser: Browser,
  pages: Record<string, string>,
  delay: number,
  prepare: Case,
  down = false,
) {
  const found = await Promise.all(
    Object.entries(pages).map(async ([name, url]) => {
      const server: Server = { shellDown: down, summaryDown: down, calls: [], answered: [] };
      const page = await open(browser, url, delay, server);
      await prepare(page, server);
      const counts = await idle(page, server);
      await page.context().close();
      return [name, counts] as const;
    }),
  );
  console.log(`${test.info().title}：${JSON.stringify(Object.fromEntries(found))}`);
  expect(Object.fromEntries(found)).toEqual(
    Object.fromEntries(Object.keys(pages).map((name) => [name, {}])),
  );
}

for (const delay of [0, 300]) {
  const server = delay ? `服务器 ${delay} 毫秒回答` : "服务器马上回答";

  test(`打开后放着不动（${server}）：不重复读`, async ({ browser }) => {
    await check(browser, PAGES, delay, async (_page, state) => {
      await expect.poll(() => state.answered.length).toBeGreaterThan(0);
    });
  });

  test(`读取失败又恢复以后放着不动（${server}）：不重复读`, async ({ browser }) => {
    await check(
      browser,
      PAGES,
      delay,
      async (page, state) => {
        // 先是外壳读不到，自己再读到；然后数字读不到，恢复联网时读到。
        await expect.poll(() => state.calls.includes("/me")).toBe(true);
        await page.waitForTimeout(1_000 + delay);
        state.shellDown = false;
        const summary = () => state.calls.filter((p) => p.endsWith("/summary")).length;
        await expect.poll(summary, { timeout: 15_000 }).toBeGreaterThan(0);
        await page.waitForTimeout(500 + delay);
        state.summaryDown = false;
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await expect.poll(() => state.answered.length).toBeGreaterThan(0);
      },
      true,
    );
  });

  test(`切换展会以后放着不动（${server}）：不重复读`, async ({ browser }) => {
    // 客户详情没有顶部条，不能在那里切换。
    await check(browser, TABS, delay, async (page, state) => {
      await expect.poll(() => state.answered.includes(FAIR)).toBe(true);
      await page.getByRole("banner").getByRole("button").first().click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: /科隆五金展/ })
        .click();
      await expect.poll(() => state.answered.includes(FAIR_B)).toBe(true);
    });
  });
}

import { expect, test, type Page } from "./support/test";
import { FAIR, json, stub, USER_ID } from "./support/shell-stub";

/*
 * 弱网时打开应用，读 /me 失败；网络恢复后不用点任何东西，自己显示展会、自己上传（EA-M1A-01，QA EA-QA-46）。
 * 用 playwright.ea08.config.ts 运行。后端是替身，按编号去重记下入库的内容；IndexedDB、定时器是浏览器真实的
 * （日期固定）。回到前台是模拟的 `visibilitychange`，恢复联网是浏览器自己的 `online` 事件。
 */
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
type Down = number | "timeout" | "offline";
type Server = {
  down: Down | null;
  /** 每次读 /me 的时刻（测试进程的真实时钟）。 */
  me: number[];
  submits: number;
  rows: Map<string, string>;
};

const pill = (page: Page) => page.locator("button[data-sync]");
const errorPage = (page: Page) => page.getByText("没有读取到你的展会");

/** 打开过、存了一条没传上去；然后网络变成 `down` 再打开。`snapshot: false`：手机上没有外壳的副本。 */
async function reopen(page: Page, down: Down, { snapshot = false } = {}): Promise<Server> {
  const server: Server = { down: null, me: [], submits: 0, rows: new Map() };
  let accept = false;
  await stub(page, async (route, method, p) => {
    if (p === "/me") server.me.push(Date.now());
    if (server.down === "offline") return route.abort("internetdisconnected");
    if (server.down === "timeout") return new Promise<void>(() => {});
    if (server.down) return route.fulfill({ status: server.down, body: "" });
    if (p === `/exhibitions/${FAIR}/conversation`) return json(route, { id: NOTES, messages: [] });
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    if (p === `/conversations/${NOTES}/messages` && method === "POST") {
      if (!accept) return route.fulfill({ status: 503, body: "" });
      const body = route.request().postDataJSON();
      server.submits += 1;
      server.rows.set(body.client_message_id, body.content);
      return json(route, { id: "m1", client_message_id: body.client_message_id }, 201);
    }
    return false;
  });
  await page.goto("/record");
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill("Marco，要竹制砧板");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(pill(page)).toHaveText("1 条未上传");
  if (!snapshot)
    await page.evaluate(
      (key) =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("ea-device");
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const tx = open.result.transaction("meta", "readwrite");
            tx.objectStore("meta").delete(key);
            tx.oncomplete = () => {
              open.result.close();
              resolve();
            };
          };
        }),
      `shell:${USER_ID}`,
    );
  accept = true;
  server.down = down;
  server.me = [];
  await page.reload();
  if (snapshot)
    // 读 /me 超时（8 秒）以后才用副本。
    await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible({ timeout: 20_000 });
  else await expect(errorPage(page)).toBeVisible({ timeout: 20_000 });
  return server;
}

/** 没有点过任何东西：展会显示出来，那一条传上去，服务器上正好一条。 */
async function expectRecovered(page: Page, server: Server, timeout: number) {
  await expect(errorPage(page)).toHaveCount(0, { timeout });
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  await expect(page.getByText("法兰克福春季家居展").first()).toBeVisible();
  await expect(pill(page)).toHaveText("已全部上传", { timeout });
  await page.waitForTimeout(500);
  expect(server.submits).toBe(1);
  expect([...server.rows.values()]).toEqual(["Marco，要竹制砧板"]);
}

for (const down of ["timeout", "offline", 503, 408, 499] as const)
  test(`打开时 /me ${down}：恢复后不点任何东西，一次退避之内自己显示展会并传上去`, async ({
    page,
  }) => {
    const server = await reopen(page, down);
    server.down = null; // 没有 online 事件：弱网恢复时浏览器常常不发
    await expectRecovered(page, server, 8_000);
  });

test("用手机上的副本打开（/me 超时）：恢复后自己传上去，不等前台每 60 秒的检查", async ({
  page,
}) => {
  const server = await reopen(page, "timeout", { snapshot: true });
  server.down = null;
  await expectRecovered(page, server, 20_000);
});

for (const [when, wake] of [
  ["恢复联网", (page: Page) => page.context().setOffline(false)],
  [
    "回到前台",
    (page: Page) =>
      page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))),
  ],
] as const)
  test(`${when}：马上再读 /me，不等退避`, async ({ page }) => {
    const server = await reopen(page, "offline");
    if (when === "恢复联网") await page.context().setOffline(true);
    // 等过第一次自动再读（5 秒）：下一次要到 30 秒以后，之后读到的只能是事件触发的。
    const before = server.me.length;
    await expect.poll(() => server.me.length, { timeout: 8_000 }).toBeGreaterThan(before);
    await page.waitForTimeout(1_500);
    await expect(errorPage(page)).toBeVisible();
    server.down = null;
    const reads = server.me.length;
    const wokenAt = Date.now();
    await wake(page);
    await expect.poll(() => server.me.length).toBeGreaterThan(reads);
    expect(server.me[reads] - wokenAt).toBeLessThan(1_000);
    await expectRecovered(page, server, 3_000);
  });

test("一直断网：42 秒里只在 5 秒、35 秒左右各再读一次，页面文字不变、不闪“正在读取”", async ({
  page,
}) => {
  const server = await reopen(page, "offline");
  await page.context().setOffline(true);
  await page.evaluate(() => {
    const w = window as unknown as { sawLoading: boolean };
    w.sawLoading = false;
    new MutationObserver(() => {
      if (document.body.textContent?.includes("正在读取")) w.sawLoading = true;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  const alert = page.getByRole("alert").filter({ has: errorPage(page) });
  const text = await alert.textContent();
  const opened = server.me.length;
  const last = server.me[opened - 1];
  await page.waitForTimeout(42_000);
  const again = server.me.slice(opened).map((at) => Math.round((at - last) / 1000));
  expect(again).toHaveLength(2);
  expect(Math.abs(again[0] - 5)).toBeLessThanOrEqual(2);
  expect(Math.abs(again[1] - 35)).toBeLessThanOrEqual(3);
  expect(await alert.textContent()).toBe(text);
  expect(await page.evaluate(() => (window as unknown as { sawLoading: boolean }).sawLoading)).toBe(
    false,
  );
  expect(server.rows.size).toBe(0);
});

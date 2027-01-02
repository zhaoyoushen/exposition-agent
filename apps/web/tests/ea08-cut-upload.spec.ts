import path from "node:path";
import { expect, test, type Page } from "./support/test";
import { prepare, RECORDED_MS, startRecording, storedItems } from "./support/write-failed";
import { NOW } from "./support/shell-stub";

/*
 * 上传被网关或代理掐断（EA-CLOUD-06；QA EA-QA-42 实测：慢的上传被网关掐断，浏览器在 HTTP/1.1 上看到 499）。
 * 录音留在手机上、显示“上传失败”、按退避自己再试；到期补传时被掐断也不删除、不进“已删除”清单。
 * 已到期的内容读 /me 被掐断，或转写成功以后提交被掐断，同样不删（PO 2026-12-31）。
 * 回答不是我们服务器给的（登录页、代理的拒绝页）时也不算传成功、不算拒绝（QA EA-QA-46）。
 * 用 playwright.ea08.config.ts 运行。后端是替身：转写接口先回 499（没有正文，和网关给的一样），之后放行；
 * 录音、IndexedDB 是浏览器真实的。替身立刻回答，不是真的慢上传——真实的掐断见 QA 的证据。
 */
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
const DAY_MS = 24 * 60 * 60 * 1000;

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

type Gateway = {
  cut: number | null;
  transcribes: number;
  /** 读 /me、提交文字时替身回的状态码；null 或不给 = 放行。 */
  me?: number | null;
  meCuts?: number;
  /** 读 /me 一直不回答；`meHung` 是这样挂着的请求数。 */
  meHangs?: boolean;
  meHung?: number;
  submit?: number | null;
  submitCuts?: number;
  /** 真的断网时设为 true：`setOffline` 拦不住替身，替身自己把每个请求断开。 */
  offline?: boolean;
  /** 断网期间断开了几次读 /me。 */
  offlineMe?: number;
  /** 转写请求先不回答，等它完成（截补传横幅用）。 */
  hold?: Promise<void>;
};

/** 替身后端；`gateway.cut` 是状态码时，转写请求得到这个状态、没有正文。 */
async function prepareCut(page: Page, gateway: Gateway) {
  return prepare(page, {
    extra: (route, method, p) => {
      if (gateway.offline) {
        if (p === "/me") gateway.offlineMe = (gateway.offlineMe ?? 0) + 1;
        return route.abort("internetdisconnected");
      }
      if (p === "/me" && gateway.me) {
        gateway.meCuts = (gateway.meCuts ?? 0) + 1;
        return route.fulfill({ status: gateway.me, body: "" });
      }
      if (p === "/me" && gateway.meHangs) {
        gateway.meHung = (gateway.meHung ?? 0) + 1;
        return new Promise<void>(() => {});
      }
      if (p === `/conversations/${NOTES}/messages` && method === "POST" && gateway.submit) {
        gateway.submitCuts = (gateway.submitCuts ?? 0) + 1;
        return route.fulfill({ status: gateway.submit, body: "" });
      }
      if (p !== `/conversations/${NOTES}/transient-transcription`) return false;
      gateway.transcribes += 1;
      if (gateway.hold) return gateway.hold.then(() => route.fulfill({ status: 499, body: "" }));
      if (gateway.cut === null) return false;
      return route.fulfill({ status: gateway.cut, body: "" });
    },
  });
}

/** 录一段并存下；返回时第一次上传已经被掐断。 */
async function recordAndGetCut(page: Page, gateway: Gateway) {
  await page.goto("/record");
  await startRecording(page);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect.poll(() => gateway.transcribes).toBe(1);
  await expect
    .poll(async () => (await storedItems(page)).map((item) => item.attempts))
    .toEqual([1]);
}

/** “已删除”清单里有几条（直接读 IndexedDB）。 */
const deletedCount = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const count = open.result.transaction("deleted").objectStore("deleted").count();
          count.onsuccess = () => {
            open.result.close();
            resolve(count.result);
          };
          count.onerror = () => reject(count.error);
        };
      }),
  );

const syncPanel = (page: Page) => page.getByRole("dialog", { name: "还有 1 条在这台手机上" });

for (const status of [499, 408]) {
  test(`录音上传被掐断（${status}）：留在手机上，显示“上传失败 1 次”，不是“转写失败”；5 秒后自己再试，传上去只有一条`, async ({
    page,
  }) => {
    const gateway: Gateway = { cut: status, transcribes: 0 };
    const uploads = await prepareCut(page, gateway);
    await recordAndGetCut(page, gateway);

    const [item] = await storedItems(page);
    expect(item).toMatchObject({
      captureKind: "voice",
      state: "saved",
      attempts: 1,
      text: null,
      transcribeFailure: null,
      rejectReason: null,
      expiry: null,
    });
    expect(item.chunkCount).toBeGreaterThan(0); // 录音还在
    expect((item.lastFailure as { code: string }).code).toBe(`HTTP_${status}`);
    await page.getByRole("button", { name: /1 条未上传/ }).click();
    await expect(syncPanel(page).getByText("上传失败 1 次")).toBeVisible();
    await expect(page.getByText(/转写失败|无法上传/)).toHaveCount(0);
    expect(uploads.submits).toHaveLength(0);

    // 不点“立即同步”：过了 5 秒的退避，页面自己再传一次（测试里时钟是冻结的，所以把它拨过去）。
    gateway.cut = null;
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + 6_000);
    await expect.poll(() => gateway.transcribes, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => uploads.submits.length).toBe(1);
    await expect.poll(async () => (await storedItems(page)).length).toBe(0);
    expect(uploads.submits[0].client_message_id).toBe(item.id);
    expect(uploads.audio).toHaveLength(1); // 只有放行的那一次真的到了服务器
    expect(uploads.audio[0]).toBeGreaterThan(0);
    expect(await deletedCount(page)).toBe(0);
    await page.waitForTimeout(1_000);
    expect(uploads.submits).toHaveLength(1); // 没有第二条
  });
}

test("已到期的录音补传被掐断（499）：不删除、不进“已删除”清单，“已到期，等待上传”；之后“立即同步”传上去只有一条", async ({
  page,
}) => {
  const gateway: Gateway = { cut: 499, transcribes: 0 };
  const uploads = await prepareCut(page, gateway);
  await recordAndGetCut(page, gateway);
  const [saved] = await storedItems(page);

  // 8 天以后重新打开（新的一次打开）：这条已过 7 天，补传，又被掐断。
  await page.clock.setFixedTime(NOW.getTime() + 8 * DAY_MS);
  await page.reload();
  await expect.poll(() => gateway.transcribes).toBe(2);
  await expect
    .poll(async () => (await storedItems(page)).map((item) => item.expiry))
    .toEqual(["waiting"]);
  const [waiting] = await storedItems(page);
  expect(waiting).toMatchObject({ id: saved.id, state: "saved", transcribeFailure: null });
  expect(waiting.chunkCount).toBe(saved.chunkCount); // 录音原样还在
  expect(await deletedCount(page)).toBe(0);
  await expect(page.getByText("已到期，等待上传").first()).toBeVisible();
  // “N 条内容已到期删除”的提示没有出现（它的标题一直在页面里、平时是隐藏的，所以只看看得见的）。
  await expect(page.getByText(/已到期删除|转写失败/).filter({ visible: true })).toHaveCount(0);
  // 还在等 5 秒的退避（测试里时钟是冻结的），不会接着又试。
  await page.waitForTimeout(1_500);
  expect(gateway.transcribes).toBe(2);
  expect(uploads.submits).toHaveLength(0);

  gateway.cut = null;
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  await syncPanel(page).getByRole("button", { name: "立即同步" }).click();
  await expect.poll(() => uploads.submits.length).toBe(1);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(uploads.submits[0].client_message_id).toBe(saved.id);
  expect(uploads.audio).toHaveLength(1);
  expect(await deletedCount(page)).toBe(0);
});

test("重新打开时 /me 一直不回答：8 秒后放弃，内容留着，“立即同步”可以点；恢复后传上去只有一条", async ({
  page,
}) => {
  const gateway: Gateway = { cut: 499, transcribes: 0 };
  const uploads = await prepareCut(page, gateway);
  await recordAndGetCut(page, gateway);
  const [saved] = await storedItems(page);

  gateway.cut = null;
  gateway.meHangs = true;
  gateway.meHung = 0;
  await page.reload();
  // 刷新之后才数：网页自己掐断的请求，浏览器报 requestfailed。
  let gaveUp = 0;
  page.on("requestfailed", (request) => {
    if (request.url().endsWith("/api/v1/me")) gaveUp += 1;
  });
  // 引擎读一次，业务请求之前自动读一次（结果由后面的请求共用）。
  await expect.poll(() => gateway.meHung ?? 0).toBeGreaterThan(1);
  // 服务器从不回答，只能等网页自己放弃；没有时限的那一个会一直挂着。
  await expect
    .poll(() => gaveUp === gateway.meHung, { timeout: 30_000, intervals: [100] })
    .toBe(true);
  gateway.meHangs = false;
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  const syncNow = syncPanel(page).getByRole("button", { name: "立即同步" });
  await expect(syncNow).toBeEnabled();
  expect((await storedItems(page)).map((item) => item.id)).toEqual([saved.id]);
  expect(uploads.submits).toHaveLength(0);

  await syncNow.click();
  await expect.poll(() => uploads.submits.length, { timeout: 15_000 }).toBe(1);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(uploads.submits[0].client_message_id).toBe(saved.id);
  expect(await deletedCount(page)).toBe(0);
});

const PORTAL = "<html><body>Sign in to Wi-Fi</body></html>";
const page200 = { status: 200, contentType: "text/html", body: PORTAL };

test("提交得到 200 的登录页：不算传成功，内容留在手机上，胶囊不说“已全部上传”；之后同一条自己传上去", async ({
  page,
}) => {
  const portal = { on: true, submits: 0, receipts: 0 };
  const uploads = await prepare(page, {
    extra: (route, method, p) => {
      if (p === "/sync/receipts") portal.receipts += 1;
      if (!portal.on || method !== "POST" || !p.endsWith("/messages")) return false;
      portal.submits += 1;
      return route.fulfill(page200);
    },
  });
  await page.goto("/record");
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill("Casa Brisa 的 Marco");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect.poll(() => portal.receipts).toBe(1);
  await expect
    .poll(async () => (await storedItems(page)).map((item) => [item.state, item.attempts]))
    .toEqual([["saved", 1]]);
  const [saved] = await storedItems(page);
  await expect(page.getByRole("button", { name: /1 条未上传/ })).toBeVisible();
  await expect(page.getByText("已全部上传")).toHaveCount(0);

  portal.on = false;
  await page.clock.setFixedTime(NOW.getTime() + 6_000);
  await expect.poll(() => uploads.submits.length, { timeout: 15_000 }).toBe(1);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(uploads.submits[0].client_message_id).toBe(saved.id);
  expect(portal.submits).toBe(1);
  expect(await deletedCount(page)).toBe(0);
});

test("到期的录音补传得到代理的 403 网页：不删除，“已到期，等待上传”；“立即同步”传上去只有一条", async ({
  page,
}) => {
  const gateway: Gateway = { cut: 499, transcribes: 0 };
  const uploads = await prepareCut(page, gateway);
  await recordAndGetCut(page, gateway);
  const [saved] = await storedItems(page);

  gateway.cut = 403;
  await page.clock.setFixedTime(NOW.getTime() + 8 * DAY_MS);
  await page.reload();
  await expect.poll(() => gateway.transcribes).toBe(2);
  await expect(page.getByText("已到期，等待上传").first()).toBeVisible();
  expect(await deletedCount(page)).toBe(0);

  gateway.cut = null;
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  await syncPanel(page).getByRole("button", { name: "立即同步" }).click();
  await expect.poll(() => uploads.submits.length).toBe(1);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(uploads.submits[0].client_message_id).toBe(saved.id);
  expect(await deletedCount(page)).toBe(0);
});

/** 触发一轮同步，和手机重新连上网时一样（不重新加载页面）。 */
const reconnect = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("online")));

for (const status of [499, 503]) {
  test(`到期时读 /me 被掐断（${status}）：不删除，“已到期，等待上传”；下一轮读到了就自己传上去，只有一条`, async ({
    page,
  }) => {
    const gateway: Gateway = { cut: 499, transcribes: 0 };
    const uploads = await prepareCut(page, gateway);
    await recordAndGetCut(page, gateway);
    const [saved] = await storedItems(page);

    // 应用一直开着，过了 7 天；这一轮的 /me 被掐断。
    gateway.me = status;
    gateway.cut = null;
    await page.clock.setFixedTime(NOW.getTime() + 8 * DAY_MS);
    await reconnect(page);
    await expect.poll(() => gateway.meCuts ?? 0).toBeGreaterThan(0);
    await page.waitForTimeout(1_000);
    expect((await storedItems(page)).map((item) => item.id)).toEqual([saved.id]);
    expect(await deletedCount(page)).toBe(0);
    expect(gateway.transcribes).toBe(1); // 读不到 /me 就不上传
    // 这一轮什么都没改，标签要等页面自己每 30 秒一次的刷新才换成现在的说法。
    await expect(page.getByText("已到期，等待上传").first()).toBeVisible({ timeout: 35_000 });
    await expect(page.getByText(/已到期删除/).filter({ visible: true })).toHaveCount(0);

    // 同一次打开，不点“立即同步”：下一轮读到了，自己传上去。
    gateway.me = null;
    await reconnect(page);
    await expect.poll(() => uploads.submits.length).toBe(1);
    await expect.poll(async () => (await storedItems(page)).length).toBe(0);
    expect(uploads.submits[0].client_message_id).toBe(saved.id);
    expect(await deletedCount(page)).toBe(0);
  });

  test(`到期的录音转写成功、提交被掐断（${status}）、回执说没入库：文字留在手机上，不删除；“立即同步”用同一个编号再提交，不重新转写`, async ({
    page,
  }) => {
    const gateway: Gateway = { cut: 499, transcribes: 0 };
    const uploads = await prepareCut(page, gateway);
    await recordAndGetCut(page, gateway);
    const [saved] = await storedItems(page);

    gateway.cut = null;
    gateway.submit = status;
    await page.clock.setFixedTime(NOW.getTime() + 8 * DAY_MS);
    await page.reload();
    await expect.poll(() => gateway.submitCuts ?? 0).toBe(1);
    await expect
      .poll(async () => (await storedItems(page)).map((item) => item.expiry))
      .toEqual(["waiting"]);
    const [waiting] = await storedItems(page);
    expect(waiting).toMatchObject({ id: saved.id, state: "saved", maybeSent: false });
    expect(waiting.text).toBe("Casa Brisa 的 Marco");
    expect(await deletedCount(page)).toBe(0);
    await expect(page.getByText("已到期，等待上传").first()).toBeVisible();
    await expect(page.getByText(/已到期删除/).filter({ visible: true })).toHaveCount(0);

    gateway.submit = null;
    await page.getByRole("button", { name: /1 条未上传/ }).click();
    await syncPanel(page).getByRole("button", { name: "立即同步" }).click();
    await expect.poll(() => uploads.submits.length).toBe(1);
    await expect.poll(async () => (await storedItems(page)).length).toBe(0);
    expect(uploads.submits[0].client_message_id).toBe(saved.id);
    expect(gateway.transcribes).toBe(2); // 第一次被掐断，第二次成功；之后没有再转写
    expect(await deletedCount(page)).toBe(0);
  });
}

test("真的断网满 7 天：不删除，“已到期，等待上传”；连上以后自己传上去，只有一条", async ({
  page,
}) => {
  const gateway: Gateway = { cut: 499, transcribes: 0 };
  const uploads = await prepareCut(page, gateway);
  await recordAndGetCut(page, gateway);
  const [saved] = await storedItems(page);

  gateway.cut = null;
  gateway.offline = true;
  await page.context().setOffline(true);
  expect(await page.evaluate(() => navigator.onLine)).toBe(false);
  await page.clock.setFixedTime(NOW.getTime() + 8 * DAY_MS);
  // 回到前台会跑一轮；读 /me 发不出去。
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => gateway.offlineMe ?? 0).toBeGreaterThan(0);
  await page.waitForTimeout(1_000);
  expect(await deletedCount(page)).toBe(0);
  await expect(page.getByText("已到期，等待上传").first()).toBeVisible({ timeout: 35_000 });
  expect((await storedItems(page)).map((item) => item.id)).toEqual([saved.id]);
  expect(await deletedCount(page)).toBe(0);

  gateway.offline = false;
  await page.context().setOffline(false); // 浏览器自己发出 online 事件
  await expect.poll(() => uploads.submits.length).toBe(1);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(uploads.submits[0].client_message_id).toBe(saved.id);
  expect(await deletedCount(page)).toBe(0);
});

const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-cloud-06");

/** 设 SHELL_SCREENSHOTS=1 时写截图；平时什么都不做。 */
async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  for (const viewport of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(300);
    await page.screenshot({
      path: path.join(SHOT_DIR, `${name}-${viewport.width}x${viewport.height}.png`),
    });
  }
}

test("补传横幅和同步面板的说明按新规则写（Designer 定稿）", async ({ page }) => {
  const gateway: Gateway = { cut: 499, transcribes: 0 };
  await prepareCut(page, gateway);
  await recordAndGetCut(page, gateway);

  let release = () => {};
  gateway.hold = new Promise((resolve) => (release = resolve));
  await page.clock.setFixedTime(NOW.getTime() + 8 * DAY_MS);
  await page.reload();
  await expect(page.getByText("1 条内容已到期，正在试着上传")).toBeVisible();
  await expect(
    page.getByText("没传上的先留着，稍后再试；服务器明确不收的会被删除。"),
  ).toBeVisible();
  await shoot(page, "01-catch-up-banner");

  release();
  await expect(page.getByText("已到期，等待上传").first()).toBeVisible();
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  await expect(
    syncPanel(page).getByText("上传成功后会自动从手机删除。没上传的最多保留 30 天，到期自动删除。"),
  ).toBeVisible();
  await shoot(page, "02-sync-panel");
});

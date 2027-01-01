import { expect, test, type Page } from "./support/test";
import { json, NOW, USER_ID } from "./support/shell-stub";
import {
  prepare,
  RECORDED_MS,
  startRecording,
  storedItems,
  type Uploads,
} from "./support/write-failed";

/*
 * 新内容先传（EA-M1A-02）：上一条一结束，途中新存的就接着传，不等前台每 60 秒的检查；
 * 手机上有到期的内容时，新的只等正在传的那一条，到期的随后都轮到；旧内容的回执一直查不到时，新的也照样传。
 * 用 playwright.ea08.config.ts 运行。后端是替身，识别、转写和提交按给定的时间回答；
 * 页面里的 `Date` 是冻结的，但定时器和这里量的时间都是真实的。
 */
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
const EPOCH = "5e5e0000-0000-4000-8000-000000000001";
const FAIR = "e1a0c0de-0000-4000-8000-00000000000a";
const TEAM = "7ea70000-0000-4000-8000-000000000001";
const DAY_MS = 24 * 60 * 60 * 1000;
/** “几秒内”：每分钟的检查远在这之后。 */
const SOON_MS = 4_000;
/** 查回执最多等多久（`api-client.ts` 的默认超时）。 */
const RECEIPTS_TIMEOUT_MS = 8_000;

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

type Slow = { transcribe?: number; submit?: number; receiptsHang?: boolean };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 替身后端；`arrived`：每条提交到达的真实时刻，按文字记。 */
async function open(page: Page, slow: Slow) {
  const arrived = new Map<string, number>();
  const uploads: Uploads = await prepare(page, {
    extra: async (route, method, p) => {
      if (p === `/conversations/${NOTES}/transient-transcription`) await wait(slow.transcribe ?? 0);
      if (p === `/conversations/${NOTES}/messages` && method === "POST") {
        const text = route.request().postDataJSON().content as string;
        expect(arrived.has(text), `“${text}”提交了两次`).toBe(false);
        arrived.set(text, Date.now());
        await wait(slow.submit ?? 0);
      }
      if (p === "/sync/receipts" && slow.receiptsHang) await new Promise(() => {}); // 永远不回答
      if (p === "/sync/receipts") return json(route, { accepted: [] });
      return false;
    },
  });
  await page.goto("/record");
  return { arrived, uploads };
}

/** 在手机上放 `count` 条以前存下的文字（默认 8 天前，已到期），再重新打开。 */
async function reopenWithOld(
  page: Page,
  count: number,
  { label = "到期", age = 8 * DAY_MS, maybeSent = false } = {},
) {
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  const items = Array.from({ length: count }, (_, n) => ({
    id: `e0000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    ownerUserId: USER_ID,
    teamId: TEAM,
    teamName: "展位团队",
    membershipEpoch: EPOCH,
    exhibitionId: FAIR,
    exhibitionTimeZone: "Europe/Berlin",
    target: { kind: "inbox" },
    captureKind: "text",
    captureGroupId: null,
    firstSavedAt: new Date(NOW.getTime() - age + n * 1000).toISOString(),
    text: `${label} ${n + 1}`,
    durationMs: null,
    mime: null,
    chunkCount: 0,
    state: "saved",
    transcribeFailure: null,
    blocked: null,
    rejectReason: null,
    maybeSent,
    attempts: 0,
    lastFailure: null,
    expiry: null,
  }));
  await page.evaluate(
    (rows) =>
      new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("ea-device");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const tx = request.result.transaction("items", "readwrite");
          for (const row of rows) tx.objectStore("items").put(row);
          tx.oncomplete = () => {
            request.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    items,
  );
  await page.reload();
}

/** 在记录首页打一条字存下；返回存好的真实时刻。 */
async function type(page: Page, text: string): Promise<number> {
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill(text);
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  return Date.now();
}

test("录音还在转写时记下一位：录音一传完，下一位就接着传，各一条", async ({ page }) => {
  const { arrived } = await open(page, { transcribe: 6_000 });
  await startRecording(page);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.getByRole("button", { name: "说完了" }).click();
  await type(page, "下一位");
  expect(arrived.size).toBe(0); // 录音还在转写
  await expect.poll(() => arrived.size, { timeout: 20_000 }).toBe(2);
  const [recording, next] = [...arrived.values()];
  expect([...arrived.keys()]).toEqual(["Casa Brisa 的 Marco", "下一位"]);
  expect(next - recording).toBeLessThan(SOON_MS);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
});

for (const count of [1, 5, 20]) {
  test(`手机上有 ${count} 条到期的，正在传时存下新的：只等正在传的那一条，到期的随后都传上去`, async ({
    page,
  }) => {
    const submit = 1_000;
    const { arrived } = await open(page, { submit });
    await reopenWithOld(page, count);
    await expect.poll(() => arrived.size).toBeGreaterThan(0);
    const saved = await type(page, "新的");
    await expect.poll(() => arrived.has("新的"), { timeout: 30_000 }).toBe(true);
    expect(arrived.get("新的")! - saved).toBeLessThan(submit + SOON_MS);
    // 存好以后、新的之前，最多再有一条到期的刚好开始传。
    const between = [...arrived].filter(([, at]) => at > saved && at < arrived.get("新的")!);
    expect(between.length).toBeLessThanOrEqual(1);
    await expect.poll(() => arrived.size, { timeout: 40_000 }).toBe(count + 1);
    expect([...arrived.keys()].filter((text) => text !== "新的")).toEqual(
      Array.from({ length: count }, (_, n) => `到期 ${n + 1}`),
    );
    await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  });
}

test("5 条旧内容“可能已发出”、查回执一直没有回应：新的最多等这一次查询，旧的不重发", async ({
  page,
}) => {
  const { arrived } = await open(page, { receiptsHang: true });
  const asked = page.waitForRequest((request) => request.url().endsWith("/sync/receipts"));
  await reopenWithOld(page, 5, { label: "旧的", age: 60 * 60 * 1000, maybeSent: true });
  await asked;
  const saved = await type(page, "新的");
  await expect.poll(() => arrived.has("新的"), { timeout: 30_000 }).toBe(true);
  expect(arrived.get("新的")! - saved).toBeLessThan(RECEIPTS_TIMEOUT_MS + SOON_MS);
  await expect.poll(async () => (await storedItems(page)).length).toBe(5);
  expect([...arrived.keys()]).toEqual(["新的"]);
});

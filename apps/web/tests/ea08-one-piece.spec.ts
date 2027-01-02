import { expect, test, type Page } from "./support/test";
import { panel, prepare, setFailWrites, startRecording, storedItems } from "./support/write-failed";

/*
 * 整段写和分块写存下的录音都能解码、时长对、结尾不缺（EA-DEVICE-04）。用 playwright.ea08.config.ts 运行。
 * “像 iPhone”是去掉 `userAgentData` 的 Chromium：走的是 iPhone 那条路，编码器不是 iPhone 的。
 * Windows 上的 Playwright WebKit 没有 MediaRecorder，真正的 WebKit 录音只能在真机上验证。
 */
test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

const likeIphone = (page: Page) =>
  page.addInitScript(() =>
    Object.defineProperty(Navigator.prototype, "userAgentData", { get: () => undefined }),
  );

const hide = (page: Page) =>
  page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  });

/** 记下录音器真正录了多久：页面的时钟是冻结的，用事件的时间戳算。 */
const timeRecorder = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as { recordedSeconds: number };
    const Original = window.MediaRecorder;
    window.MediaRecorder = class extends Original {
      constructor(stream: MediaStream, options?: MediaRecorderOptions) {
        super(stream, options);
        let started = 0;
        this.addEventListener("start", (event) => (started = event.timeStamp));
        this.addEventListener(
          "stop",
          (event) => (w.recordedSeconds = (event.timeStamp - started) / 1000),
        );
      }
    };
  });

/** 从 IndexedDB 读出录音，拼起来解码。 */
const decoded = (page: Page) =>
  page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("ea-device");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    const chunks = await new Promise<{ seq: number; data: ArrayBuffer }[]>((resolve, reject) => {
      const all = db.transaction("chunks").objectStore("chunks").getAll();
      all.onsuccess = () => resolve(all.result);
      all.onerror = () => reject(all.error);
    });
    db.close();
    const data = chunks.sort((a, b) => a.seq - b.seq).map((chunk) => chunk.data);
    const audio = await new OfflineAudioContext(1, 1, 48_000).decodeAudioData(
      await new Blob(data).arrayBuffer(),
    );
    return {
      pieces: chunks.length,
      seconds: audio.duration,
      recorded: (window as unknown as { recordedSeconds: number }).recordedSeconds,
    };
  });

/** 存下的是一条，能解码，时长和真正录的差不到半秒。 */
async function expectWhole(page: Page, mime: RegExp) {
  await expect
    .poll(async () => (await storedItems(page)).map((item) => item.state))
    .toEqual(["saved"]);
  expect((await storedItems(page))[0].mime).toMatch(mime);
  const audio = await decoded(page);
  expect(audio.recorded).toBeGreaterThan(3);
  expect(Math.abs(audio.seconds - audio.recorded)).toBeLessThan(0.5);
  return audio.pieces;
}

async function record(page: Page) {
  await timeRecorder(page);
  await prepare(page, { upload: false });
  await page.goto("/record");
  await startRecording(page);
  await page.waitForTimeout(2500);
}

const done = (page: Page) => page.getByRole("button", { name: "说完了" }).click();
// Playwright 自带的 Chromium 没有 mp4 编码器，那时按顺序用 webm。
const ONE_PIECE = /^audio\/(mp4|webm)/;

test("像 iPhone：说完了，存下一整段", async ({ page }) => {
  await likeIphone(page);
  await record(page);
  expect(await storedItems(page)).toEqual([]);
  await done(page);
  expect(await expectWhole(page, ONE_PIECE)).toBe(1);
});

test("像 iPhone：录音途中切到后台，存下一整段", async ({ page }) => {
  await likeIphone(page);
  await record(page);
  await hide(page);
  expect(await expectWhole(page, ONE_PIECE)).toBe(1);
});

test("像 iPhone：写不进手机，再存一次存下一整段", async ({ page }) => {
  await likeIphone(page);
  await record(page);
  await setFailWrites(page, true);
  await done(page);
  await expect(panel(page)).toBeVisible();
  await setFailWrites(page, false);
  await page.getByRole("button", { name: "再存一次", exact: true }).click();
  expect(await expectWhole(page, ONE_PIECE)).toBe(1);
});

test("安卓：照旧每秒一块的 webm，拼起来是完整的", async ({ page }) => {
  await record(page);
  await done(page);
  expect(await expectWhole(page, /^audio\/webm/)).toBeGreaterThan(2);
});

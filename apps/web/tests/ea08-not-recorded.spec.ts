import path from "node:path";
import { expect, test, type Page } from "./support/test";
import { json } from "./support/shell-stub";
import {
  LEAD,
  leadDetail,
  panel,
  prepare,
  startRecording,
  storedItems,
} from "./support/write-failed";

/*
 * 录音中按后退，和没录到声音时的提示条（EA-DEVICE-05）。用 playwright.ea08.config.ts 运行；
 * SHELL_SCREENSHOTS=1 时把 360×640、390×844 的截图写到 docs/ux/screenshots/ea-device-05/。
 * 后退是浏览器历史记录真的退一步。Chromium 关掉麦克风后照样交出声音，所以这里只证明流程走得通；
 * iPhone 上“先停、再关麦克风”的顺序由 use-recorder.test.tsx 里照 WebKit 做的替身守住，真机要另外确认。
 */
test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

const EMPTY = "刚才那段没录到，没有存下。请再录一次，或打字记录。";
const NOT_STARTED = "没能开始录音。请再试一次，也可以先打字。";
const SHOTS = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-device-05");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const notices = (page: Page) =>
  page.getByRole("status").filter({ hasText: /没录到|没能开始|已存/, visible: true });

/** 换成一点声音都交不出来的录音器：停止时只给一个空数据，再发 stop。 */
const emptyRecorder = (page: Page) =>
  page.addInitScript(() => {
    class Empty {
      static isTypeSupported = () => true;
      state = "inactive";
      mimeType = "audio/webm";
      ondataavailable: ((event: { data: Blob }) => void) | null = null;
      onstop: (() => void) | null = null;
      start() {
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob([]) });
          this.onstop?.();
        }, 50);
      }
    }
    window.MediaRecorder = Empty as unknown as typeof MediaRecorder;
  });

/** 从“我的”走到记录首页，历史里有上一页。 */
async function homeFromMe(page: Page) {
  await page.goto("/me");
  await page.getByRole("navigation").getByRole("link", { name: /^记录/ }).click();
  await expect(page).toHaveURL(/\/record$/);
}

/** 只有这一条提示，最多两行，“知道了”够大，不盖住底部导航；两种尺寸各看一次、截一张。 */
async function expectNotice(page: Page, text: string, shot: string) {
  const notice = notices(page);
  await expect(notice).toHaveCount(1);
  await expect(notice).toContainText(text);
  const original = page.viewportSize()!;
  for (const [width, height] of [
    [360, 640],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    const lines = await notice.locator("p").evaluate((p) => {
      const style = getComputedStyle(p);
      const inner = p.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      return Math.round(inner / parseFloat(style.lineHeight));
    });
    expect(lines).toBeLessThanOrEqual(2);
    const dismiss = (await button(page, "知道了").boundingBox())!;
    expect(dismiss.width).toBeGreaterThanOrEqual(44);
    expect(dismiss.height).toBeGreaterThanOrEqual(44);
    const box = (await notice.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    const nav = page.getByRole("navigation");
    if (await nav.count())
      expect(box.y + box.height).toBeLessThanOrEqual((await nav.last().boundingBox())!.y);
    if (process.env.SHELL_SCREENSHOTS)
      await page.screenshot({ path: path.join(SHOTS, `${shot}-${width}x${height}.png`) });
  }
  await page.setViewportSize(original);
  // 不自动消失（成功的提示 4 秒就没了）。
  await page.waitForTimeout(4500);
  await expect(notice).toHaveCount(1);
  await expect(panel(page)).toHaveCount(0);
  expect(await storedItems(page)).toEqual([]);
}

test("录音中按后退：录到的存下来一条，麦克风关掉，不说没录到", async ({ page }) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      const media = await original(constraints);
      (window as unknown as { microphone: MediaStream }).microphone = media;
      return media;
    };
  });
  await prepare(page, { upload: false });
  await homeFromMe(page);
  await startRecording(page);
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
  await expect
    .poll(async () => (await storedItems(page)).map((item) => [item.captureKind, item.state]))
    .toEqual([["voice", "saved"]]);
  const bytes = await page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction("chunks").objectStore("chunks").getAll();
          all.onsuccess = () => {
            open.result.close();
            resolve(all.result.reduce((sum, chunk) => sum + chunk.data.byteLength, 0));
          };
          all.onerror = () => reject(all.error);
        };
      }),
  );
  expect(bytes).toBeGreaterThan(0);
  expect(
    await page.evaluate(() =>
      (window as unknown as { microphone: MediaStream }).microphone
        .getTracks()
        .map((track) => track.readyState),
    ),
  ).toEqual(["ended"]);
  await expect(page.getByText(EMPTY)).toHaveCount(0);
});

test("记录首页：点了“说完了”但没录到声音", async ({ page }) => {
  await emptyRecorder(page);
  await prepare(page, { upload: false });
  await page.goto("/record");
  await startRecording(page);
  await button(page, "说完了").click();
  await expectNotice(page, EMPTY, "01-home-empty");
  await button(page, "知道了").click();
  await expect(notices(page)).toHaveCount(0);
});

test("录音中按后退、没录到声音：在退回的那一页上说；再开始录音时消失", async ({ page }) => {
  await emptyRecorder(page);
  await prepare(page, { upload: false });
  await homeFromMe(page);
  await startRecording(page);
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
  await expectNotice(page, EMPTY, "02-back-empty");
  await page.getByRole("navigation").getByRole("link", { name: /^记录/ }).click();
  await expect(notices(page)).toHaveCount(1);
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(button(page, "说完了")).toBeEnabled();
  await expect(page.getByText(EMPTY)).toHaveCount(0);
});

test("客户详情“补充一条”：没录到声音", async ({ page }) => {
  await emptyRecorder(page);
  await prepare(page, {
    upload: false,
    extra: (route, _method, p) =>
      p === `/leads/${LEAD}` ? json(route, leadDetail()) : Promise.resolve(false),
  });
  await page.goto(`/leads/${LEAD}`);
  await startRecording(page, /^录音$/);
  await button(page, "说完了").click();
  await expectNotice(page, EMPTY, "03-lead-empty");
});

test("记录首页：麦克风打开之前切走，没能开始录音", async ({ page }) => {
  await page.addInitScript(() => {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      await new Promise<void>((resolve) => {
        (window as unknown as { openMicrophone: () => void }).openMicrophone = resolve;
      });
      return original(constraints);
    };
  });
  await prepare(page, { upload: false });
  await page.goto("/record");
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await button(page, "知道了，开始录音").click();
  await page.waitForFunction(() => "openMicrophone" in window);
  const visibility = (state: "hidden" | "visible") =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }, state);
  await visibility("hidden");
  await page.evaluate(() => (window as unknown as { openMicrophone: () => void }).openMicrophone());
  await expect(notices(page)).toHaveCount(1);
  await visibility("visible");
  await expectNotice(page, NOT_STARTED, "04-home-not-started");
  await expect(page.getByText("麦克风未授权")).toHaveCount(0);
});

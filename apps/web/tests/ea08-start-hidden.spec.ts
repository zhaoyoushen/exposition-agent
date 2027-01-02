import { expect, test } from "./support/test";
import { prepare, storedItems } from "./support/write-failed";

/*
 * 点了录音、麦克风还没打开就切到后台（EA-DEVICE-05）：不能在后台开始录。
 * 用 playwright.ea08.config.ts 运行。切到后台是改 `visibilityState` 再发事件，不是真的后台。
 */
test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

type Held = {
  openMicrophone?: () => void;
  microphone?: MediaStream;
  recorders: number;
};

test("等麦克风时切到后台：麦克风关掉，不录音，回到记录首页，手机上没有新内容", async ({ page }) => {
  await page.addInitScript(() => {
    const held = window as unknown as Held;
    held.recorders = 0;
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (constraints) => {
      await new Promise<void>((resolve) => (held.openMicrophone = resolve));
      held.microphone = await original(constraints);
      return held.microphone;
    };
    const Original = window.MediaRecorder;
    window.MediaRecorder = class extends Original {
      constructor(stream: MediaStream, options?: MediaRecorderOptions) {
        super(stream, options);
        held.recorders += 1;
      }
    };
  });
  await prepare(page, { upload: false });
  await page.goto("/record");
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await page.getByRole("button", { name: "知道了，开始录音" }).click();
  await expect(page.getByRole("button", { name: "请稍候" })).toBeVisible();
  await page.waitForFunction(() => Boolean((window as unknown as Held).openMicrophone));

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    (window as unknown as Held).openMicrophone!();
  });

  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as Held).microphone?.getTracks().map((track) => track.readyState),
      ),
    )
    .toEqual(["ended"]);
  await expect(page.getByRole("button", { name: /请稍候|说完了/ })).toHaveCount(0);
  await expect(page).toHaveURL(/\/record$/);
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as Held).recorders)).toBe(0);
  expect(await storedItems(page)).toEqual([]);
});

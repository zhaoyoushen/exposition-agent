import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { stub } from "./support/shell-stub";
import { panel, recordUntilWriteFails, setFailWrites } from "./support/write-failed";

/*
 * “这段录音没存进手机”面板（样稿 08-05）：按多少次 Esc 或返回，录音都不丢（M1 item 184）。
 * 用 playwright.ea08.config.ts 运行；后端是替身，录音和 IndexedDB 是浏览器真实的。
 * Esc 和安卓返回键在 Chromium 里是同一个机制（CloseWatcher），连按几次后浏览器会不问页面直接关掉对话框；
 * 浏览器的后退（桌面按钮、iPhone 滑动）走历史记录，是另一条路，单独测。
 * SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/m1-retry-pill/。
 */
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/m1-retry-pill");
async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  for (const [width, height] of [
    [360, 640],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    await page.screenshot({
      path: path.join(
        SHOT_DIR,
        `${name}-${process.env.SHOT_LABEL ?? "after"}-${width}x${height}.png`,
      ),
    });
  }
}

/** 面板还在、焦点在“再存一次”；存下后照常上传，“说一位客户”还能用。 */
async function expectKeptThenSaved(
  page: Page,
  state: Awaited<ReturnType<typeof recordUntilWriteFails>>,
) {
  await expect(page).toHaveURL(/\/record$/);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole("button", { name: "再存一次" })).toBeFocused();
  // 存储还满着：再存又失败，面板还在。
  await panel(page).getByRole("button", { name: "再存一次" }).click();
  await expect(panel(page)).toBeVisible();
  await setFailWrites(page, false);
  await panel(page).getByRole("button", { name: "再存一次" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  await shoot(page, "08-recording-saved");
  await expect.poll(() => state.submits.length).toBe(1);
  expect(state.audio).toHaveLength(1);
  expect(state.audio[0]).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: /已全部上传/ })).toBeVisible();
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(page.getByRole("button", { name: "说完了" })).toBeEnabled();
}

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

test("连按 10 次 Esc：面板每次都马上回来，录音能存下、上传，录音按钮能用", async ({ page }) => {
  const state = await recordUntilWriteFails(page);
  // 记下浏览器真的强行关过，否则这个用例没有意义。
  await panel(page).evaluate((dialog) => {
    const w = window as unknown as { forced: number };
    w.forced = 0;
    dialog.addEventListener("close", () => (w.forced += 1));
  });
  for (let i = 0; i < 10; i += 1) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(50);
    expect.soft(await panel(page).isVisible(), `第 ${i + 1} 次 Esc 之后`).toBe(true);
  }
  expect(await page.evaluate(() => (window as unknown as { forced: number }).forced)).not.toBe(0);
  await shoot(page, "07-recording-panel-back");
  await expectKeptThenSaved(page, state);
});

test("连按 10 次浏览器后退：不离开这一页，录音能存下、上传，录音按钮能用", async ({ page }) => {
  const state = await recordUntilWriteFails(page);
  for (let i = 0; i < 10; i += 1) {
    await page.goBack({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(100);
  }
  await expectKeptThenSaved(page, state);
});

test("存下以后，后退一次就回到上一页（不留多余的历史记录）", async ({ page }) => {
  await recordUntilWriteFails(page);
  await setFailWrites(page, false);
  await panel(page).getByRole("button", { name: "再存一次" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
});

test("普通面板：按 Esc 照常关上，再按也不会自己回来，录音按钮能用", async ({ page }) => {
  await stub(page, () => false);
  await page.goto("/record");
  for (let round = 0; round < 3; round += 1) {
    await page.getByRole("button", { name: /查看手机上的内容/ }).click();
    const sheet = page.getByRole("dialog", { name: "这台手机上的内容都已上传" });
    await expect(sheet).toBeVisible();
    for (let i = 0; i < 4; i += 1) await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
  }
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(page.getByRole("button", { name: "知道了，开始录音" })).toBeVisible();
});

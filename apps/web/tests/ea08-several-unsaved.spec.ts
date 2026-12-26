import { expect, test, type Page } from "@playwright/test";
import { NOW } from "./support/shell-stub";
import {
  panel,
  prepare,
  RECORDED_MS,
  setFailWrites,
  startRecording,
  storedItems,
} from "./support/write-failed";

/*
 * 几段都没存进手机（M1 item 197，架构师）：前一段还在写，用户已经离开又记了一条，两段都失败。
 * 一段都不能丢，先没存成的先处理。用 playwright.ea08.config.ts 运行。
 */
const SECOND_MS = 10_000;
const TEXT = "Marco，要 200 把椅子";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const home = (page: Page) => page.getByRole("heading", { name: "记录", exact: true });

const asksBeforeLeaving = (page: Page) =>
  page.evaluate(() => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });

const setVisibility = (page: Page, state: "hidden" | "visible") =>
  page.evaluate((value) => {
    Object.defineProperty(document, "visibilityState", { value, configurable: true });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  }, state);

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
  // 慢手机：录完以后要等测试放行才开始收尾和写入。
  await page.addInitScript(() => {
    const w = window as unknown as { slowStop: boolean; letGo: () => void };
    w.slowStop = false;
    const go = new Promise<void>((resolve) => (w.letGo = resolve));
    const original = Object.getOwnPropertyDescriptor(MediaRecorder.prototype, "onstop")!;
    Object.defineProperty(MediaRecorder.prototype, "onstop", {
      ...original,
      set(this: MediaRecorder, handler: ((event: Event) => void) | null) {
        original.set!.call(this, (event: Event) => {
          if (w.slowStop) void go.then(() => handler?.call(this, event));
          else handler?.call(this, event);
        });
      },
    });
  });
});

/** 录第一段，还没写完就离开；回到记录页做 `next`；这时第一段没存成，出面板。 */
async function firstFailsDuring(page: Page, next: () => Promise<void>) {
  await prepare(page, { upload: false });
  await page.goto("/me");
  await page.getByRole("link", { name: "记录", exact: true }).click();
  await startRecording(page);
  await setFailWrites(page, true);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.evaluate(() => ((window as unknown as { slowStop: boolean }).slowStop = true));
  await button(page, "说完了").click();
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
  await page.evaluate(() => ((window as unknown as { slowStop: boolean }).slowStop = false));
  await page.getByRole("link", { name: "记录", exact: true }).click();
  await expect(home(page)).toBeVisible();
  await next();
  await page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
  await expect(panel(page)).toBeVisible();
  await expect(shownFor(page, "00:42")).toBeVisible();
}

/** 面板后面那一屏上的录音时长（外壳显示的那一份，不是正在录的）。 */
const shownFor = (page: Page, time: string) => page.getByText(time).last();

async function recordAgain(page: Page) {
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(button(page, "说完了")).toBeEnabled();
  await page.waitForTimeout(1200);
}

/** 第一段的面板开着时，第二段也没存成。 */
async function bothFail(page: Page) {
  await firstFailsDuring(page, () => recordAgain(page));
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + SECOND_MS);
  await setVisibility(page, "hidden");
  await page.waitForTimeout(500);
  await setVisibility(page, "visible");
  await page.waitForTimeout(700);
  // 面板还是第一段的。
  await expect(panel(page)).toHaveCount(1);
  await expect(shownFor(page, "00:42")).toBeVisible();
  await expect(page.getByText("00:10")).toHaveCount(0);
}

const FIRST = { durationMs: RECORDED_MS, firstSavedAt: NOW.toISOString() };
const SECOND = {
  durationMs: SECOND_MS,
  firstSavedAt: new Date(NOW.getTime() + RECORDED_MS).toISOString(),
};

async function saveSecond(page: Page) {
  await expect(panel(page)).toBeVisible();
  await expect(shownFor(page, "00:10")).toBeVisible();
  await expect(page.getByText("00:42")).toHaveCount(0);
  await expect(button(page, "再存一次")).toBeFocused();
  expect(await asksBeforeLeaving(page)).toBe(true);
  // 后退仍然留住。
  await page.evaluate(() => history.back());
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(/\/record$/);
  await expect(panel(page)).toBeVisible();
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  expect(await asksBeforeLeaving(page)).toBe(false);
}

const byTime = (items: Record<string, unknown>[]) =>
  items.sort((a, b) => String(a.firstSavedAt).localeCompare(String(b.firstSavedAt)));

test("两段都没存成：存下第一段后是第二段的面板，时长和时间是它自己的，两段都存下", async ({
  page,
}) => {
  await bothFail(page);
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await saveSecond(page);
  const items = byTime(await storedItems(page));
  expect(items).toHaveLength(2);
  expect(items[0]).toMatchObject({ captureKind: "voice", state: "saved", ...FIRST });
  expect(items[1]).toMatchObject({ captureKind: "voice", state: "saved", ...SECOND });
  // 没有多出来的历史记录：后退一次就是上一页。
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
});

test("两段都没存成：放弃第一段，第二段还在，能存下", async ({ page }) => {
  await bothFail(page);
  await setFailWrites(page, false);
  await panel(page).getByRole("button", { name: "放弃这段录音" }).click();
  await page
    .getByRole("alertdialog", { name: "放弃这段录音？" })
    .getByRole("button", { name: "放弃这段录音" })
    .click();
  await saveSecond(page);
  const items = await storedItems(page);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject(SECOND);
});

test("正在录第二段时第一段没存成：存下第一段，第二段接着录，也能存下", async ({ page }) => {
  await firstFailsDuring(page, () => recordAgain(page));
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  await expect(button(page, "说完了")).toBeEnabled();
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + SECOND_MS);
  await button(page, "说完了").click();
  await expect(button(page, "说完了")).toHaveCount(0);
  const items = byTime(await storedItems(page));
  expect(items).toHaveLength(2);
  expect(items[0]).toMatchObject(FIRST);
  expect(items[1]).toMatchObject({ durationMs: SECOND_MS, state: "saved" });
});

test("正在打字时前一段录音没存成：存下录音，打了一半的字还在", async ({ page }) => {
  await firstFailsDuring(page, async () => {
    await page.getByRole("button", { name: /打字记录/ }).click();
    await page.getByLabel("记录内容").fill(TEXT);
  });
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  await expect(page.getByLabel("记录内容")).toHaveValue(TEXT);
  await button(page, "存下来").click();
  await expect(page.getByRole("dialog", { name: "打字记录" })).toHaveCount(0);
  expect((await storedItems(page)).map((item) => item.captureKind).sort()).toEqual([
    "text",
    "voice",
  ]);
});

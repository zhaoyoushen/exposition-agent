import { expect, test, type Page } from "@playwright/test";
import {
  backgroundAndReturn,
  panel,
  prepare,
  RECORDED_MS,
  recordUntilWriteFails,
  setFailWrites,
  signInAs,
  startRecording,
  storedItems,
} from "./support/write-failed";
import { json, NOW } from "./support/shell-stub";

/*
 * 切到别的应用（微信、来电）再回来（M1 item 197，QA）：没存进手机的内容还在，也不会自己又开始录音。
 * 用 playwright.ea08.config.ts 运行。后台是模拟的 `visibilitychange`，不是真的切应用。
 */
const TEXT = "Marco，要 200 把椅子";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const typing = (page: Page) => page.getByRole("dialog", { name: "打字记录" });
const box = (page: Page) => page.getByLabel("记录内容");
const confirmGiveUp = (page: Page) => page.getByRole("alertdialog", { name: "放弃这段录音？" });

test.beforeEach(async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
  await page.addInitScript(() => {
    const w = window as unknown as { micOpened: number };
    w.micOpened = 0;
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (constraints) => {
      w.micOpened += 1;
      return original(constraints);
    };
  });
});

const micOpened = (page: Page) =>
  page.evaluate(() => (window as unknown as { micOpened: number }).micOpened);

/** 麦克风只打开过一次（没有第二次录音）；再存一次存下的是原来那段。 */
async function expectSameRecording(page: Page) {
  await expect(panel(page)).toBeVisible();
  expect(await micOpened(page)).toBe(1);
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  const items = await storedItems(page);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    captureKind: "voice",
    state: "saved",
    durationMs: RECORDED_MS,
    firstSavedAt: NOW.toISOString(),
  });
  expect(await micOpened(page)).toBe(1);
}

test("面板开着时切到后台再回来，两次：面板还在，录音能存下", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false });
  await backgroundAndReturn(page);
  await expect(panel(page)).toBeVisible();
  await backgroundAndReturn(page);
  await expectSameRecording(page);
});

test("放弃的确认开着时切到后台再回来：确认还在，不算放弃，录音能存下", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false });
  await panel(page).getByRole("button", { name: "放弃这段录音" }).click();
  await expect(confirmGiveUp(page)).toBeVisible();
  await backgroundAndReturn(page);
  await expect(confirmGiveUp(page)).toBeVisible();
  await button(page, "先不放弃").click();
  await expectSameRecording(page);
});

test("从面板进的打字页切到后台再回来：没存过的字还在，关掉后录音也还在", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false });
  await button(page, "改为打字记下要点").click();
  await box(page).fill(TEXT);
  await backgroundAndReturn(page);
  await expect(box(page)).toHaveValue(TEXT);
  await button(page, "关闭").click();
  await button(page, "放弃").click();
  await expectSameRecording(page);
});

test("打的字没存成时切到后台再回来：改过的字还在，能存下", async ({ page }) => {
  await prepare(page, { upload: false });
  await page.goto("/record");
  await page.getByRole("button", { name: /打字记录/ }).click();
  await box(page).fill("Marco");
  // 还没存过的字也不能丢。
  await backgroundAndReturn(page);
  await expect(box(page)).toHaveValue("Marco");
  await setFailWrites(page, true);
  await button(page, "存下来").click();
  await expect(page.getByText(/^没存进手机。/)).toBeVisible();
  await box(page).fill(TEXT);
  await backgroundAndReturn(page);
  await expect(box(page)).toHaveValue(TEXT);
  await setFailWrites(page, false);
  await button(page, "存下来").click();
  await expect(typing(page)).toHaveCount(0);
  expect((await storedItems(page))[0]).toMatchObject({ captureKind: "text", text: TEXT });
  expect(await micOpened(page)).toBe(0);
});

test("后退几步、正在带回来的途中切到后台再回来：回到录音页，录音能存下", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via: ["待处理", "客户"] });
  await page.evaluate(() => {
    // 不让它一步步走回来，留在中间那一页，等着在后面打开录音页。
    history.forward = () => undefined;
    history.go(-2);
  });
  await expect(page).toHaveURL(/\/leads$/);
  await backgroundAndReturn(page);
  await expect(page).toHaveURL(/\/record$/);
  await page.waitForTimeout(700);
  await expectSameRecording(page);
});

test("断网、停在别的页面时切到后台再回来：面板还在，录音能存下", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via: ["待处理", "客户"] });
  await page.context().setOffline(true);
  await page.evaluate(() => {
    history.forward = () => undefined;
    history.go(-2);
  });
  await expect(page).toHaveURL(/\/leads$/);
  await backgroundAndReturn(page, { offline: true });
  await expect(page).toHaveURL(/\/leads$/);
  await expectSameRecording(page);
});

test("面板开着时断网又联网：重新读到一样的 /me，面板还在，录音能存下", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false });
  await page.context().setOffline(true);
  await page.waitForTimeout(500);
  await expect(panel(page)).toBeVisible();
  const read = page.waitForResponse((response) => response.url().endsWith("/api/v1/me"));
  await page.context().setOffline(false);
  await read;
  await page.waitForTimeout(700);
  await expectSameRecording(page);
});

test("面板开着时 /me 读失败、下一次又读到：面板还在，录音能存下", async ({ page }) => {
  let down = false;
  await recordUntilWriteFails(page, {
    upload: false,
    extra: (route, _method, p) => {
      if (p !== "/me" || !down) return false;
      return json(route, { error: { code: "DOWN", message: "" } }, 503);
    },
  });
  down = true;
  await backgroundAndReturn(page);
  await expect(panel(page)).toBeVisible();
  down = false;
  await backgroundAndReturn(page);
  await expectSameRecording(page);
});

test("重新登录后 /me 读不到，点“重新读取”整个外壳重读：面板一直在，录音能存下", async ({
  page,
}) => {
  let down = false;
  await recordUntilWriteFails(page, {
    upload: false,
    extra: (route, _method, p) => {
      if (p !== "/me" || !down) return false;
      return json(route, { error: { code: "DOWN", message: "" } }, 503);
    },
  });
  down = true;
  await signInAs(page, null);
  await expect(page).toHaveURL(/\/login/);
  await signInAs(page, "same");
  await expect(panel(page)).toBeVisible();
  await expect(page.getByText("没有读取到你的展会")).toHaveCount(1);
  down = false;
  // 面板是模态的，用户点不到；直接触发，整个外壳走一遍“读取中”。
  await page
    .getByRole("button", { name: "重新读取", includeHidden: true })
    .evaluate((element) => (element as HTMLButtonElement).click());
  await expect(page.getByText("没有读取到你的展会")).toHaveCount(0);
  await page.waitForTimeout(700);
  await expectSameRecording(page);
});

test("面板开着时下面的录音按钮被触发：不开始新的录音", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false });
  // 用户点不到它（面板是模态的）；直接触发，确认录音屏自己也会拒绝。
  await page
    .getByRole("button", { name: /说一位客户/, includeHidden: true })
    .evaluate((element) => (element as HTMLButtonElement).click());
  await page.waitForTimeout(700);
  await expectSameRecording(page);
});

for (const fail of [true, false])
  test(`录音途中切到后台，回来时还没写完，写入${fail ? "失败" : "成功"}：不会自己又开始录音`, async ({
    page,
  }) => {
    await prepare(page, { upload: false });
    await page.goto("/record");
    await startRecording(page);
    if (fail) await setFailWrites(page, true);
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
    // 慢手机：录音器过一会儿才交出最后一段，写入排在它后面。
    await page.evaluate(() => {
      const original = MediaRecorder.prototype.stop;
      MediaRecorder.prototype.stop = function () {
        setTimeout(() => original.call(this), 2500);
      };
    });
    await backgroundAndReturn(page);
    await page.waitForTimeout(2500);
    if (fail) return expectSameRecording(page);
    await expect(page.getByText(/^录音被打断，已存下/)).toBeVisible();
    expect(await storedItems(page)).toHaveLength(1);
    expect(await micOpened(page)).toBe(1);
  });

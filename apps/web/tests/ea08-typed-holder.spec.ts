import { expect, test, type Page } from "./support/test";
import { json, NOW } from "./support/shell-stub";
import {
  panel,
  prepare,
  pushRoute,
  recordUntilWriteFails,
  setFailWrites,
  shoot,
  signInAs,
  startRecording,
  storedItems,
} from "./support/write-failed";

/*
 * 打的字没存进手机（M1 item 197）：字留在框里、能接着改；后退和 ✕ 走同一条路，只有“放弃”才离开。
 * 用 playwright.ea08.config.ts 运行，说明见 ea08-recording-holder.spec.ts。
 */
const SAVED = "已存到手机，可以接待下一位了。";
const TEXT = "Marco，要 200 把椅子";
const EDITED = "Marco，要 300 把椅子，周五前报价";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const typing = (page: Page) => page.getByRole("dialog", { name: "打字记录" });
const box = (page: Page) => page.getByLabel("记录内容");
const failure = (page: Page) =>
  page.getByText("没存进手机。手机存储写入失败，文字还在这一页上，请再存一次。");
const confirm = (page: Page) => page.getByRole("dialog", { name: "放弃这段文字？" });

/** 我的 → 待处理 → 客户 → 记录，打一段字，存失败。 */
async function typeUntilWriteFails(page: Page) {
  await prepare(page, { upload: false });
  await page.goto("/me");
  for (const tab of ["待处理", "客户", "记录"]) {
    const link = page.getByRole("navigation").getByRole("link", { name: new RegExp(`^${tab}`) });
    await link.click();
    await expect(link).toHaveAttribute("aria-current", "page");
  }
  await page.getByRole("button", { name: /打字记录/ }).click();
  await box(page).fill(TEXT);
  await setFailWrites(page, true);
  await button(page, "存下来").click();
  await expect(failure(page)).toBeVisible();
}

async function expectKept(page: Page, text: string) {
  await expect(page).toHaveURL(/\/record$/);
  await expect(typing(page)).toBeVisible();
  await expect(box(page)).toHaveValue(text);
  await expect(failure(page)).toBeVisible();
}

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

for (const steps of [1, 2, 3]) {
  test(`没存成以后后退 ${steps} 步：留在打字页先问，继续写字还在；改过再存，存下的是改过的`, async ({
    page,
  }) => {
    await typeUntilWriteFails(page);
    await expect(button(page, "存下来")).toBeFocused();
    if (steps === 1) await shoot(page, "06-typed-failed");
    await page.evaluate((n) => history.go(-n), steps);
    await expect(confirm(page).getByText("写好的内容不会保存。", { exact: true })).toBeVisible();
    await page.waitForTimeout(1300);
    if (steps === 1) await shoot(page, "07-typed-back-confirm");
    await button(page, "继续写").click();
    await expectKept(page, TEXT);
    await box(page).fill(EDITED);
    // 存储还满着：再存又失败。
    await button(page, "存下来").click();
    await expectKept(page, EDITED);
    await setFailWrites(page, false);
    await button(page, "存下来").click();
    await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
    await expect(typing(page)).toHaveCount(0);
    const items = await storedItems(page);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ captureKind: "text", text: EDITED, state: "saved" });
    // 存下以后后退一次就正常离开，也不再被带回来。
    await page.waitForTimeout(300);
    await page.goBack();
    await expect(page).toHaveURL(/\/leads$/);
    await page.waitForTimeout(1300);
    await expect(page).toHaveURL(/\/leads$/);
  });
}

test("连按后退、Esc、点遮罩、“关闭”都不算放弃；点“放弃”才离开，什么都不存", async ({ page }) => {
  await typeUntilWriteFails(page);
  for (const gap of [0, 100]) {
    await page.evaluate(async (ms) => {
      for (let i = 0; i < 5; i += 1) {
        history.back();
        await new Promise((done) => setTimeout(done, ms));
      }
    }, gap);
    await page.waitForTimeout(1300);
    await expect(confirm(page)).toBeVisible();
    await confirm(page).getByRole("button", { name: "关闭" }).click();
    await expectKept(page, TEXT);
  }
  // 连按 Esc：中间没有点按，后面几次是被浏览器强行关掉的。
  for (let i = 0; i < 6; i += 1) {
    await button(page, "关闭").evaluate((el: HTMLElement) => el.click());
    await expect(confirm(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(confirm(page)).toHaveCount(0);
    await expectKept(page, TEXT);
  }
  await button(page, "关闭").click();
  await page.mouse.click(20, 20);
  await expect(confirm(page)).toHaveCount(0);
  await expectKept(page, TEXT);

  await button(page, "关闭").click();
  await button(page, "放弃").click();
  await expect(typing(page)).toHaveCount(0);
  await expect(page).toHaveURL(/\/record$/);
  await expect(page.getByText(/已存到手机，/)).toHaveCount(0);
  expect(await storedItems(page)).toHaveLength(0);
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page).toHaveURL(/\/leads$/);
});

test("没存成以后把字删光：后退直接关掉打字页，没有可丢的", async ({ page }) => {
  await typeUntilWriteFails(page);
  await box(page).fill("");
  await page.evaluate(() => history.back());
  await expect(typing(page)).toHaveCount(0);
  await expect(confirm(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(/\/record$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/leads$/);
});

test("用别的办法到了另一页：带回打字页，改过的字和失败那一行都在", async ({ page }) => {
  await typeUntilWriteFails(page);
  await box(page).fill(EDITED);
  await page.evaluate(() => {
    (window as unknown as { next: { router: { push: (to: string) => void } } }).next.router.push(
      "/me",
    );
  });
  await page.waitForURL(/\/me$/);
  await page.waitForURL(/\/record$/);
  await expectKept(page, EDITED);
});

test("刷新时浏览器先问；存下以后不问", async ({ page }) => {
  await typeUntilWriteFails(page);
  let asked = 0;
  page.on("dialog", (dialog) => {
    asked += dialog.type() === "beforeunload" ? 1 : 0;
    void dialog.dismiss();
  });
  await page.evaluate(() => location.reload());
  await expect.poll(() => asked).toBe(1);
  await expectKept(page, TEXT);
  await setFailWrites(page, false);
  await button(page, "存下来").click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  expect(asked).toBe(1);
});

test("登录过期：同一个人回来，改过的字还在；换成别的账号一次都看不到", async ({ page }) => {
  await typeUntilWriteFails(page);
  await box(page).fill(EDITED);
  await signInAs(page, null);
  await expect(page).toHaveURL(/\/login/);
  await signInAs(page, "same");
  await expectKept(page, EDITED);
  await signInAs(page, null);
  await expect(page).toHaveURL(/\/login/);
  await page.evaluate(() => {
    const w = window as unknown as { shown: number };
    w.shown = 0;
    new MutationObserver(() => {
      if (document.querySelector("#typing-text")) w.shown += 1;
    }).observe(document, { childList: true, subtree: true });
  });
  await signInAs(page, "7d1c0e4a-1111-4a2b-8c3d-0000000000bb");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  await signInAs(page, "same");
  await page.waitForTimeout(1500);
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { shown: number }).shown)).toBe(0);
});

test("录音和从面板打的字都没存成：回来先是打字页，放弃文字后是面板，录音还能存", async ({
  page,
}) => {
  await recordUntilWriteFails(page, { upload: false });
  await button(page, "改为打字记下要点").click();
  await box(page).fill(TEXT);
  await button(page, "存下来").click();
  await expect(failure(page)).toBeVisible();
  await box(page).fill(EDITED);
  await page.evaluate(() => history.back());
  await expect(confirm(page)).toContainText("写好的内容不会保存。录音还在。");
  await button(page, "继续写").click();
  // 界面整个卸载过再回来，靠的是保管的那一份。
  await signInAs(page, null);
  await expect(page).toHaveURL(/\/login/);
  await signInAs(page, "same");
  await expectKept(page, EDITED);
  await expect(panel(page)).toHaveCount(0);
  await button(page, "关闭").click();
  await expect(confirm(page)).toContainText("写好的内容不会保存。录音还在。");
  await button(page, "放弃").click();
  await expect(panel(page)).toBeVisible();
  await button(page, "改为打字记下要点").click();
  await expect(box(page)).toHaveValue("");
  await expect(failure(page)).toHaveCount(0);
  await button(page, "关闭").click();
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  const items = await storedItems(page);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ captureKind: "voice", state: "saved" });
});

test("待处理里的“改为打字”没存成：同样留住；存下后代替那条录音，不多出一条", async ({ page }) => {
  await prepare(page, {
    extra: (route, _method, p) =>
      p.endsWith("/transient-transcription")
        ? json(route, { status: "succeeded", original_text: "" })
        : p.endsWith("/messages")
          ? json(route, { error: { code: "DOWN", message: "", retryable: true } }, 503)
          : false,
  });
  await page.goto("/record");
  await startRecording(page);
  await button(page, "说完了").click();
  await expect.poll(async () => (await storedItems(page))[0]?.state).toBe("transcribe_failed");
  const before = (await storedItems(page))[0];
  await page
    .getByRole("navigation")
    .getByRole("link", { name: /^待处理/ })
    .click();
  await button(page, "改为打字").click();
  await box(page).fill(TEXT);
  await setFailWrites(page, true);
  await button(page, "存下来").click();
  await expect(failure(page)).toBeVisible();
  await page.evaluate(() => history.back());
  await button(page, "继续写").click();
  await expect(page).toHaveURL(/\/inbox$/);
  // 第一次没写进去：录音还在，没有多出一条。
  expect(await storedItems(page)).toEqual([before]);
  const SAVED_AT = NOW.getTime() + 60 * 60 * 1000;
  await page.clock.setFixedTime(SAVED_AT);
  await setFailWrites(page, false);
  await button(page, "存下来").click();
  await expect(typing(page)).toHaveCount(0);
  const items = await storedItems(page);
  expect(items).toHaveLength(1);
  expect(items[0].id).not.toBe(before.id); // 新编号（EA-M1A-03）
  // 期限从存下的这一刻重新算（PO 2027-01-01）。
  expect(Date.parse(items[0].firstSavedAt as string)).toBe(SAVED_AT);
  expect(items[0]).toMatchObject({
    captureKind: "text",
    text: TEXT,
  });
});

test("没有网、前进回来没走到：打字页就在眼前，不弹离开确认，能存下", async ({ page }) => {
  await typeUntilWriteFails(page);
  let asked = 0;
  page.on("dialog", (dialog) => {
    asked += 1;
    void dialog.dismiss();
  });
  await page.context().setOffline(true);
  await page.evaluate(() => {
    history.forward = () => undefined;
    history.go(-2);
  });
  await button(page, "继续写").click();
  await page.waitForTimeout(3500);
  await expect(page).toHaveURL(/\/leads$/);
  await expect(box(page)).toHaveValue(TEXT);
  await expect(failure(page)).toBeVisible();
  await setFailWrites(page, false);
  await button(page, "存下来").click();
  await expect(typing(page)).toHaveCount(0);
  await expect(page.getByRole("status").filter({ hasText: SAVED })).toHaveCount(1);
  expect((await storedItems(page))[0]).toMatchObject({ captureKind: "text", text: TEXT });
  expect(asked).toBe(0);
});

test("没有网、在没有底部导航的页面上存下：到下一个标签页才出提示", async ({ page }) => {
  await prepare(page, { upload: false });
  await page.goto("/me");
  await page.getByRole("link", { name: "公司背景与术语" }).click();
  await expect(page).toHaveURL(/\/me\/company$/);
  await pushRoute(page, "/record");
  await page.getByRole("button", { name: /打字记录/ }).click();
  await box(page).fill(TEXT);
  await setFailWrites(page, true);
  await button(page, "存下来").click();
  await expect(failure(page)).toBeVisible();
  await page.context().setOffline(true);
  await page.evaluate(() => {
    history.forward = () => undefined;
    history.go(-2);
  });
  await button(page, "继续写").click();
  await expect(page).toHaveURL(/\/me\/company$/);
  await setFailWrites(page, false);
  await button(page, "存下来").click();
  await expect(typing(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(page.getByText(SAVED)).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByText(SAVED)).toHaveCount(1);
});

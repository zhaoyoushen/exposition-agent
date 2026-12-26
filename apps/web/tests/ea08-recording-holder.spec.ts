import { expect, test, type Page } from "@playwright/test";
import { FAIR, json, NOW } from "./support/shell-stub";
import {
  panel,
  prepare,
  pushRoute,
  RECORDED_MS,
  recordUntilWriteFails,
  setFailWrites,
  shoot,
  signInAs,
  startRecording,
  storedItems,
} from "./support/write-failed";

/*
 * 没存进手机的录音属于应用，不属于录音那一页（M1 item 197）：后退几步、改为打字又关掉都不丢。
 * 用 playwright.ea08.config.ts 运行；SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/m1-recording-holder/。
 * 后退用 history.go / history.back，不是真的点浏览器按钮或长按后退。
 */
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const typing = (page: Page) => page.getByRole("dialog", { name: "打字记录" });
const confirmText = (page: Page) => page.getByRole("dialog", { name: "放弃这段文字？" });
const confirmGiveUp = (page: Page) => page.getByRole("alertdialog", { name: "放弃这段录音？" });
const SAVED = "已存到手机，可以接待下一位了。";

/** 在记录页、面板在、焦点在“再存一次”；存储好了以后存得下，时长和时间是录音当时的。 */
async function expectBackThenSaved(page: Page) {
  await expect(page).toHaveURL(/\/record$/);
  await expect(panel(page)).toBeVisible();
  await expect(button(page, "再存一次")).toBeFocused();
  // 等走回来的过程结束，确认它停在这里。
  await page.waitForTimeout(1300);
  await expect(page).toHaveURL(/\/record$/);
  await expect(page.getByRole("heading", { name: "记录", includeHidden: true })).toHaveCount(1);
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(page.getByText(SAVED)).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  const items = await storedItems(page);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    captureKind: "voice",
    state: "saved",
    durationMs: RECORDED_MS,
    firstSavedAt: NOW.toISOString(),
  });
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeEnabled();
}

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

const via = ["待处理", "客户"];

for (const steps of [2, 3]) {
  test(`长按后退跳 ${steps} 步：带回记录页，录音能存下，时长和时间不变`, async ({ page }) => {
    await recordUntilWriteFails(page, { upload: false, via });
    await page.evaluate((n) => history.go(-n), steps);
    await expectBackThenSaved(page);
    await page.waitForTimeout(300);
    await page.goBack();
    await expect(page).toHaveURL(/\/leads$/);
  });
}

for (const gap of [0, 100, 150, 200]) {
  test(`CPU 四分之一速度，每 ${gap} 毫秒按一次后退，共 4 次：录音还在`, async ({ page }) => {
    await recordUntilWriteFails(page, { upload: false, via });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    await page.evaluate(async (ms) => {
      for (let i = 0; i < 4; i += 1) {
        history.back();
        await new Promise((done) => setTimeout(done, ms));
      }
    }, gap);
    await expect(panel(page)).toBeVisible();
    await page.waitForTimeout(1500);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await expectBackThenSaved(page);
  });
}

test("带回来的途中面板一直盖着，中间落到的页面点不到", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via });
  await page.evaluate(() => {
    const w = window as unknown as { gaps: number; seen: Set<string> };
    w.gaps = 0;
    w.seen = new Set();
    const look = () => {
      w.seen.add(location.pathname);
      if (!document.querySelector("dialog[role=alertdialog]:modal")) w.gaps += 1;
      requestAnimationFrame(look);
    };
    look();
    // 两帧之间就可能走过去又回来：路径在 popstate 里也记一次。
    addEventListener("popstate", () => w.seen.add(location.pathname));
    history.go(-2);
  });
  await page.waitForTimeout(1500);
  const seen = await page.evaluate(() => {
    const w = window as unknown as { gaps: number; seen: Set<string> };
    return { gaps: w.gaps, paths: [...w.seen] };
  });
  expect(seen.gaps).toBe(0);
  expect(seen.paths).toContain("/leads");
  await shoot(page, "01-brought-back");
  await expectBackThenSaved(page);
});

test("录音途中就后退离开，存的时候失败：带回记录页，录音能存下", async ({ page }) => {
  await prepare(page, { upload: false });
  await page.goto("/me");
  await page.getByRole("link", { name: "记录", exact: true }).click();
  await startRecording(page);
  await setFailWrites(page, true);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.evaluate(() => history.back());
  await expectBackThenSaved(page);
});

/** 断网：`offline` 浏览器知道没有网；`unreachable` 连着 Wi-Fi、其实到不了服务器（页面请求都失败）。 */
const cutNetwork = async (page: Page, how: "offline" | "unreachable") => {
  if (how === "offline") return page.context().setOffline(true);
  await page.route(
    (url) => url.port !== "" && !url.pathname.startsWith("/_next/"),
    (route) => route.abort("connectionfailed"),
  );
};

for (const how of ["offline", "unreachable"] as const)
  for (const entry of ["存的时候已经离开录音页", "前进回来没走到"] as const)
    test(`没有网（${how}），${entry}：面板就在眼前，不弹离开确认，能存下`, async ({ page }) => {
      const asked: string[] = [];
      page.on("dialog", (dialog) => {
        asked.push(dialog.type());
        void dialog.dismiss();
      });
      if (entry === "前进回来没走到") {
        await recordUntilWriteFails(page, { upload: false, via });
        await cutNetwork(page, how);
        await page.evaluate(() => {
          history.forward = () => undefined;
          history.go(-2);
        });
      } else {
        await prepare(page, { upload: false });
        await page.goto("/me");
        await page.getByRole("link", { name: "记录", exact: true }).click();
        await startRecording(page);
        await setFailWrites(page, true);
        await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
        await cutNetwork(page, how);
        await page.evaluate(() => history.back());
      }
      await expect(panel(page)).toBeVisible();
      await expect(button(page, "再存一次")).toBeFocused();
      await page.waitForTimeout(4000);
      expect(asked).toEqual([]);
      await expect(page).toHaveURL(entry === "前进回来没走到" ? /\/leads$/ : /\/me$/);
      await expect(panel(page)).toBeVisible();
      await button(page, "再存一次").click();
      await expect(panel(page)).toBeVisible();
      await setFailWrites(page, false);
      await button(page, "再存一次").click();
      await expect(panel(page)).toHaveCount(0);
      // 这一页有底部导航：提示就出在这里，只有一条。
      await expect(page.getByRole("status").filter({ hasText: SAVED })).toHaveCount(1);
      const items = await storedItems(page);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        durationMs: RECORDED_MS,
        firstSavedAt: NOW.toISOString(),
      });
      // 那一页照常能用。
      expect(await page.evaluate(() => document.body.inert)).toBe(false);
      expect(asked).toEqual([]);
    });

test("断网时在没有底部导航的页面上存下：那里不出提示，到下一个标签页才出，只出一次", async ({
  page,
}) => {
  await prepare(page, { upload: false });
  await page.goto("/me");
  await page.getByRole("link", { name: "公司背景与术语" }).click();
  await expect(page).toHaveURL(/\/me\/company$/);
  await pushRoute(page, "/record");
  await startRecording(page);
  await setFailWrites(page, true);
  await page.context().setOffline(true);
  await page.evaluate(() => history.back());
  await expect(panel(page)).toBeVisible();
  await expect(page).toHaveURL(/\/me\/company$/);
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(page.getByText(SAVED)).toHaveCount(0);
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
  await expect(page.getByText(SAVED)).toHaveCount(1);
  await expect(page.getByText(SAVED)).toHaveCount(0, { timeout: 8000 });
});

test("断网时留在别的页面，联网后自己回到录音那一页", async ({ page }) => {
  await prepare(page, { upload: false });
  await page.goto("/me");
  await page.getByRole("link", { name: "记录", exact: true }).click();
  await startRecording(page);
  await setFailWrites(page, true);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.context().setOffline(true);
  await page.evaluate(() => history.back());
  await expect(panel(page)).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(/\/me$/);
  await page.context().setOffline(false);
  await expect(page).toHaveURL(/\/record$/, { timeout: 15_000 });
  await expectBackThenSaved(page);
  // 没有多出来的历史记录：后退一次就是上一页。
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
});

test("面板开着时刷新、后退到应用之外：浏览器先问；存下以后不问", async ({ page }) => {
  await recordUntilWriteFails(page);
  const asked: string[] = [];
  page.on("dialog", (dialog) => {
    asked.push(dialog.type());
    void dialog.dismiss();
  });
  await page.evaluate(() => location.reload());
  await expect.poll(() => asked).toEqual(["beforeunload"]);
  // 历史：about:blank、/me、/record、多放的一条。
  await page.evaluate(() => history.go(-3));
  await expect.poll(() => asked).toEqual(["beforeunload", "beforeunload"]);
  await expect(panel(page)).toBeVisible();
  await button(page, "改为打字记下要点").click();
  await page.evaluate(() => location.reload());
  await expect.poll(() => asked.length).toBe(3);
  await button(page, "关闭").click();
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(page.getByText(SAVED)).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  expect(asked).toHaveLength(3);
});

test("改为打字，没写字点 ✕ 或后退：直接回到面板，来回几次录音都在", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via });
  await button(page, "改为打字记下要点").click();
  await expect(typing(page)).toBeVisible();
  await button(page, "关闭").click();
  await expect(panel(page)).toBeVisible();
  await expect(button(page, "再存一次")).toBeFocused();
  for (const steps of [1, 2]) {
    await button(page, "改为打字记下要点").click();
    await expect(typing(page)).toBeVisible();
    await page.evaluate((n) => history.go(-n), steps);
    await expect(typing(page)).toHaveCount(0);
    await expect(panel(page)).toBeVisible();
    await page.waitForTimeout(1300);
  }
  await expectBackThenSaved(page);
});

test("改为打字，写了字点 ✕ 或后退：先问；继续写留下，放弃回到面板、录音还在", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via });
  await button(page, "改为打字记下要点").click();
  const box = page.getByLabel("记录内容");
  await box.fill("Marco，要 200 把椅子");
  await button(page, "关闭").click();
  await expect(confirmText(page)).toContainText("写好的内容不会保存。录音还在。");
  await shoot(page, "02-typing-close-confirm");
  await button(page, "继续写").click();
  await expect(box).toHaveValue("Marco，要 200 把椅子");
  for (const steps of [1, 2]) {
    await page.evaluate((n) => history.go(-n), steps);
    await expect(confirmText(page)).toBeVisible();
    await page.waitForTimeout(1300);
    await page.keyboard.press("Escape");
    await expect(confirmText(page)).toHaveCount(0);
    await expect(box).toHaveValue("Marco，要 200 把椅子");
  }
  await button(page, "关闭").click();
  await button(page, "放弃").click();
  await expect(panel(page)).toBeVisible();
  await expect(button(page, "再存一次")).toBeFocused();
  await shoot(page, "03-back-to-panel");
  await button(page, "改为打字记下要点").click();
  await expect(box).toHaveValue("");
  await button(page, "关闭").click();
  await expectBackThenSaved(page);
});

test("改为打字：存失败时录音还在；存下以后只有这条文字，不再有面板", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via });
  await button(page, "改为打字记下要点").click();
  await page.getByLabel("记录内容").fill("Marco，要 200 把椅子");
  await button(page, "存下来").click();
  await expect(page.getByText(/没存进手机。手机存储写入失败，文字还在这一页上/)).toBeVisible();
  await button(page, "关闭").click();
  await button(page, "放弃").click();
  await expect(panel(page)).toBeVisible();
  await button(page, "改为打字记下要点").click();
  await page.getByLabel("记录内容").fill("Marco，要 300 把椅子");
  await setFailWrites(page, false);
  await button(page, "存下来").click();
  await expect(page.getByText(SAVED)).toBeVisible();
  await expect(panel(page)).toHaveCount(0);
  // 半截的录音草稿也没有了。
  await expect.poll(async () => (await storedItems(page)).length).toBe(1);
  expect((await storedItems(page))[0]).toMatchObject({
    captureKind: "text",
    text: "Marco，要 300 把椅子",
  });
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page).toHaveURL(/\/leads$/);
  await page.waitForTimeout(1300);
  await expect(page).toHaveURL(/\/leads$/);
});

test("放弃这段录音：先确认；连按 Esc、后退都不算放弃；确认后回到记录首页，能马上再录", async ({
  page,
}) => {
  await recordUntilWriteFails(page, { upload: false, via });
  await page.setViewportSize({ width: 360, height: 640 });
  /** 标题、正文和按钮都在一屏里，面板里不用滚动。 */
  const fits = (dialog: ReturnType<typeof panel>) =>
    dialog.evaluate((el) => {
      const body = el.querySelector("[data-sheet-body]")!;
      return body.scrollHeight <= body.clientHeight && el.getBoundingClientRect().top >= 0;
    });
  expect(await fits(panel(page))).toBe(true);
  const giveUp = panel(page).getByRole("button", { name: "放弃这段录音" });
  expect((await giveUp.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await shoot(page, "04-panel-give-up");
  await giveUp.click();
  await expect(confirmGiveUp(page)).toContainText("这段录音会被删除，不能恢复。");
  await expect(button(page, "先不放弃")).toBeFocused();
  expect(await fits(confirmGiveUp(page))).toBe(true);
  await shoot(page, "05-give-up-confirm");
  await button(page, "先不放弃").click();
  await expect(button(page, "再存一次")).toBeFocused();

  // 每次都从确认开始，连按 6 次 Esc（其中有被浏览器强行关掉的）、后退 1 步和 2 步。
  await giveUp.click();
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(50);
    await expect(panel(page)).toBeVisible();
    await expect(button(page, "再存一次")).toBeFocused();
    // 用键盘重新进确认，不产生点按。
    await giveUp.evaluate((el: HTMLElement) => el.click());
    await expect(confirmGiveUp(page)).toBeVisible();
  }
  for (const steps of [1, 2]) {
    await page.evaluate((n) => history.go(-n), steps);
    await expect(panel(page)).toBeVisible();
    await expect(button(page, "再存一次")).toBeFocused();
    await page.waitForTimeout(1300);
    await giveUp.click();
  }
  await confirmGiveUp(page).getByRole("button", { name: "放弃这段录音" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page).toHaveURL(/\/record$/);
  await expect(page.getByText(/已存到手机，|录音被打断/)).toHaveCount(0);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  await setFailWrites(page, false);
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(button(page, "说完了")).toBeEnabled();
});

for (const [how, notice] of [
  ["再存一次", SAVED],
  ["改为打字", "已存到手机，联网后自动补充给这位客户。"],
] as const)
  test(`给客户“补充一条”时没存成，${how}：带回这位客户的页面；客户读不出来时面板也在，存下的仍是给这位客户的`, async ({
    page,
  }) => {
    const lead = "1ead0000-0000-4000-8000-000000000001";
    const conversation = "c0000000-0000-4000-8000-0000000000bb";
    let readable = true;
    await prepare(page, {
      upload: false,
      extra: (route, _method, p) => {
        if (p !== `/leads/${lead}`) return false;
        if (!readable) return json(route, { error: { code: "DOWN", message: "" } }, 503);
        return json(route, {
          id: lead,
          exhibition_id: FAIR,
          exhibition_name: "法兰克福春季家居展",
          conversation_id: conversation,
          version: 0,
          confirmed_data: null,
          draft: null,
          older_messages_before: null,
          messages: [],
          processing: {
            state: "idle",
            count: 0,
            run_id: null,
            error_code: null,
            failure_kind: null,
            has_pending_draft: false,
          },
        });
      },
    });
    await page.goto("/me");
    for (const tab of ["待处理", "客户"])
      await page
        .getByRole("navigation")
        .getByRole("link", { name: new RegExp(`^${tab}`) })
        .click();
    await expect(page).toHaveURL(/\/leads$/);
    await pushRoute(page, `/leads/${lead}?from=list`);
    await button(page, "录音").click();
    await button(page, "知道了，开始录音").click();
    await expect(button(page, "说完了")).toBeEnabled();
    await page.waitForTimeout(1200);
    await setFailWrites(page, true);
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
    await button(page, "说完了").click();
    await expect(panel(page)).toBeVisible();
    readable = false;
    await page.evaluate(() => history.go(-3));
    await page.waitForTimeout(1500);
    await expect(page).toHaveURL(new RegExp(`/leads/${lead}\\?from=list$`));
    await expect(button(page, "再存一次")).toBeFocused();
    await setFailWrites(page, false);
    if (how === "改为打字") {
      await button(page, "改为打字记下要点").click();
      await page.getByLabel("记录内容").fill("Marco，要 200 把椅子");
      await button(page, "存下来").click();
      await expect(typing(page)).toHaveCount(0);
    } else await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    const items = await storedItems(page);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      ...(how === "再存一次"
        ? { durationMs: RECORDED_MS, firstSavedAt: NOW.toISOString() }
        : { captureKind: "text" }),
      target: { kind: "lead", leadId: lead, conversationId: conversation },
    });
    // 采集那一页读不出来，没有人出提示：到下一个标签页出。
    await expect(page.getByText(notice)).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/leads$/);
    await expect(page.getByText(notice)).toHaveCount(1);
  });

test("换成别的账号：一次都不显示上一个账号的录音，换回来也没有了", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via });
  await signInAs(page, null);
  await expect(page).toHaveURL(/\/login/);
  await page.evaluate(() => {
    const w = window as unknown as { shown: number };
    w.shown = 0;
    new MutationObserver(() => {
      if (document.querySelector("[role=alertdialog]")) w.shown += 1;
    }).observe(document, { childList: true, subtree: true });
  });
  await signInAs(page, "7d1c0e4a-1111-4a2b-8c3d-0000000000bb");
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  await signInAs(page, "same");
  await page.waitForTimeout(1500);
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { shown: number }).shown)).toBe(0);
});

test("登录过期后同一个人重新登录：面板还在，录音能存下", async ({ page }) => {
  await recordUntilWriteFails(page, { upload: false, via });
  await signInAs(page, null);
  await expect(page).toHaveURL(/\/login/);
  await expect(panel(page)).toHaveCount(0);
  await signInAs(page, "same");
  await expectBackThenSaved(page);
});

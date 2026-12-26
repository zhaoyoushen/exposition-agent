import { expect, test, type Page } from "@playwright/test";
import { json, NOW } from "./support/shell-stub";
import {
  LEAD,
  leadDetail,
  panel,
  prepare,
  pushRoute,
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

/*
 * 两条不在同一页（Designer）：第一条在客户详情、第二条在记录首页，或反过来。第一条没存成时用户正在记第二条，
 * 应用不能自己换页去第一条那里，那样第二条就断了或没了。
 */
type Place = "lead" | "home";
const url = (place: Place) => (place === "lead" ? new RegExp(`/leads/${LEAD}`) : /\/record$/);
const targetOf = (place: Place) => ({ target: { kind: place === "lead" ? "lead" : "inbox" } });

async function open(page: Page, place: Place) {
  await pushRoute(page, place === "lead" ? `/leads/${LEAD}?from=list` : "/record");
  await expect(page).toHaveURL(url(place));
}

const recordButton = (page: Page, place: Place) =>
  place === "lead" ? button(page, "录音") : page.getByRole("button", { name: /说一位客户/ });
const typeButton = (page: Page, place: Place) =>
  place === "lead" ? button(page, "打字") : page.getByRole("button", { name: /打字记录/ });

/** 在 `first` 那一页录第一段，没写完就离开，到 `second` 那一页做 `next`，然后第一段没存成。 */
async function failsFromElsewhere(
  page: Page,
  first: Place,
  second: Place,
  next: () => Promise<void>,
  bodies: Record<string, unknown> = {},
  staysOn: RegExp = url(second),
) {
  const known: Record<string, unknown> = { [`/leads/${LEAD}`]: leadDetail(), ...bodies };
  await prepare(page, {
    upload: false,
    extra: (route, _method, p) => (known[p] ? json(route, known[p]) : false),
  });
  await page.goto("/me");
  // 应用开始工作以后才能在应用内换页面。
  await expect(page.getByRole("link", { name: "公司背景与术语" })).toBeVisible();
  await open(page, first);
  await recordButton(page, first).click();
  await button(page, "知道了，开始录音").click();
  await expect(button(page, "说完了")).toBeEnabled();
  await page.waitForTimeout(1200);
  await setFailWrites(page, true);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.evaluate(() => ((window as unknown as { slowStop: boolean }).slowStop = true));
  await button(page, "说完了").click();
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
  await page.evaluate(() => ((window as unknown as { slowStop: boolean }).slowStop = false));
  await open(page, second);
  await next();
  await page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
  await expect(panel(page)).toBeVisible();
  // 以前约 1 秒后自己换页。
  await page.waitForTimeout(3000);
  await expect(page).toHaveURL(staysOn);
  await expect(panel(page)).toBeVisible();
}

for (const [first, second] of [
  ["lead", "home"],
  ["home", "lead"],
] as const) {
  const way =
    first === "lead" ? "第一条在客户详情、第二条在首页" : "第一条在首页、第二条在客户详情";

  test(`${way}，正在打第二条：不换页，字还在，两条都存下`, async ({ page }) => {
    await failsFromElsewhere(page, first, second, async () => {
      await typeButton(page, second).click();
      await page.getByLabel("记录内容").fill(TEXT);
    });
    await setFailWrites(page, false);
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    await expect(page.getByLabel("记录内容")).toHaveValue(TEXT);
    await button(page, "存下来").click();
    await expect(page.getByRole("dialog", { name: "打字记录" })).toHaveCount(0);
    await expect(page).toHaveURL(url(second));
    const items = await storedItems(page);
    expect(items).toHaveLength(2);
    expect(items.find((item) => item.captureKind === "voice")).toMatchObject({
      ...FIRST,
      ...targetOf(first),
    });
    expect(items.find((item) => item.captureKind === "text")).toMatchObject({
      text: TEXT,
      ...targetOf(second),
    });
  });

  test(`${way}，正在录第二条：不换页，接着录，两条都存下`, async ({ page }) => {
    await failsFromElsewhere(page, first, second, async () => {
      await recordButton(page, second).click();
      await expect(button(page, "说完了")).toBeEnabled();
      await page.waitForTimeout(1200);
    });
    await setFailWrites(page, false);
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    await expect(button(page, "说完了")).toBeEnabled();
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + SECOND_MS);
    await button(page, "说完了").click();
    await expect(button(page, "说完了")).toHaveCount(0);
    await expect(page).toHaveURL(url(second));
    const items = await storedItems(page);
    expect(items).toHaveLength(2);
    expect(items.find((item) => item.durationMs === RECORDED_MS)).toMatchObject(targetOf(first));
    expect(items.find((item) => item.durationMs === SECOND_MS)).toMatchObject(targetOf(second));
  });

  test(`${way}，正在录的第二条结束以后：才带回第一条那一页`, async ({ page }) => {
    await failsFromElsewhere(page, first, second, async () => {
      await recordButton(page, second).click();
      await expect(button(page, "说完了")).toBeEnabled();
      await page.waitForTimeout(1200);
    });
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + SECOND_MS);
    await setVisibility(page, "hidden");
    await page.waitForTimeout(300);
    await setVisibility(page, "visible");
    // 第二条也没存成，排在后面；没有正在记的了，回到第一条那一页。
    await expect(page).toHaveURL(url(first), { timeout: 10_000 });
    await page.waitForTimeout(1300);
    await expect(shownFor(page, "00:42")).toBeVisible();
    await setFailWrites(page, false);
    await button(page, "再存一次").click();
    await expect(shownFor(page, "00:10")).toBeVisible();
    await expect(page).toHaveURL(url(second), { timeout: 10_000 });
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    const items = byTime(await storedItems(page));
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ ...FIRST, ...targetOf(first) });
    expect(items[1]).toMatchObject({ ...SECOND, ...targetOf(second) });
  });
}

/* 同一条规则也管这两处：改到一半的客户草稿、待处理里改到一半的文字。 */
test("第一条没存成时正在改客户的草稿：不换页，改动还在，后退照常先问", async ({ page }) => {
  const FIELDS = { company: "Nordlicht Haushalt GmbH", quantity: "每色 2000 个" };
  const quantity = page.getByLabel("数量", { exact: true });
  await failsFromElsewhere(page, "home", "lead", () => quantity.fill("每色 3000 个"), {
    [`/leads/${LEAD}`]: leadDetail({
      draft: {
        id: "d0000000-0000-4000-8000-000000000031",
        revision: 1,
        base_version: 0,
        status: "pending",
        candidate_data: FIELDS,
        ai_candidate_data: FIELDS,
        included_message_ids: [],
        can_edit: true,
        can_confirm: true,
        confirmer_name: "王小雨",
        split_prompt: null,
      },
    }),
  });
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(quantity).toHaveValue("每色 3000 个");
  await page.goBack();
  await expect(page.getByRole("dialog", { name: "改了 1 处，还没保存" })).toBeVisible();
  await expect(quantity).toHaveValue("每色 3000 个");
});

test("第一条没存成时正在核对页改文字：不换页，改动还在", async ({ page }) => {
  const record = "a0000000-0000-4000-8000-000000000003";
  const text = page.getByRole("textbox").first();
  await failsFromElsewhere(
    page,
    "home",
    "home",
    async () => {
      await pushRoute(page, `/inbox/review/${record}`);
      await text.fill(TEXT);
    },
    {
      "/me/pending": {
        retry: [],
        review: [
          {
            id: record,
            content: "汉堡的 Nordlicht",
            original_content: "汉堡的 Nordlicht",
            capture_kind: "voice",
            captured_at: "2026-03-12T08:14:00Z",
            created_by: "7d1c0e4a-1111-4a2b-8c3d-000000000001",
            is_mine: true,
            resolution: "needs_selection",
          },
        ],
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: 1,
        exhibition_timezone: "Europe/Berlin",
      },
    },
    new RegExp(`/inbox/review/${record}$`),
  );
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  await expect(text).toHaveValue(TEXT);
});

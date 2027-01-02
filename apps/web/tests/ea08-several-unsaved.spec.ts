import { expect, test, type Page } from "./support/test";
import { FAIR, json, NOW, type Handler } from "./support/shell-stub";
import {
  LEAD,
  LEAD_CONVERSATION,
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
    // 每段慢的排一个，`letGo` 放行最早的那段。
    const waiting: (() => void)[] = [];
    w.letGo = () => waiting.shift()?.();
    const original = Object.getOwnPropertyDescriptor(MediaRecorder.prototype, "onstop")!;
    Object.defineProperty(MediaRecorder.prototype, "onstop", {
      ...original,
      set(this: MediaRecorder, handler: ((event: Event) => void) | null) {
        original.set!.call(this, (event: Event) => {
          if (w.slowStop) waiting.push(() => handler?.call(this, event));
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
 * 两条不在同一页（Designer）：首页到客户、客户到首页、客户一到客户二（QA 的九格）。第一条没存成时用户正在记第二条，
 * 应用不能自己换页去第一条那里，那样第二条就断了或没了。
 */
type Place = "home" | "lead" | "lead2";
const LEAD2 = "1ead0000-0000-4000-8000-000000000002";
const CONVERSATIONS: Record<Place, string> = {
  home: "c0000000-0000-4000-8000-0000000000aa",
  lead: LEAD_CONVERSATION,
  lead2: "c0000000-0000-4000-8000-0000000000cc",
};
const NAMES: Record<Place, string> = { home: "首页", lead: "客户一", lead2: "客户二" };
const PATHS: Record<Place, string> = {
  home: "/record",
  lead: `/leads/${LEAD}`,
  lead2: `/leads/${LEAD2}`,
};
const url = (place: Place) => new RegExp(`${PATHS[place]}(\\?from=list)?$`);

async function open(page: Page, place: Place) {
  await pushRoute(page, place === "home" ? PATHS.home : `${PATHS[place]}?from=list`);
  await expect(page).toHaveURL(url(place));
}

const recordButton = (page: Page, place: Place) =>
  place === "home" ? page.getByRole("button", { name: /说一位客户/ }) : button(page, "录音");
const typeButton = (page: Page, place: Place) =>
  place === "home" ? page.getByRole("button", { name: /打字记录/ }) : button(page, "打字");

const setSlow = (page: Page, slow: boolean) =>
  page.evaluate((value) => {
    (window as unknown as { slowStop: boolean }).slowStop = value;
  }, slow);
const letGo = (page: Page) =>
  page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());

/** 服务器收到的记录：送到哪个会话（归给谁）、内容。 */
type Sent = { conversation: string; body: Record<string, unknown> };

/** 替身服务器：收下每个会话的转写和提交。 */
function server(bodies: Record<string, unknown> = {}) {
  const sent: Sent[] = [];
  const known: Record<string, unknown> = {
    [`/leads/${LEAD}`]: leadDetail(),
    [`/leads/${LEAD2}`]: leadDetail({ id: LEAD2, conversation_id: CONVERSATIONS.lead2 }),
    ...bodies,
  };
  const extra: Handler = async (route, method, p) => {
    const conversation = p.match(/^\/conversations\/([^/]+)\/(.+)$/);
    if (conversation && method === "POST") {
      if (conversation[2] === "transient-transcription")
        return json(route, { status: "succeeded", original_text: "Casa Brisa 的 Marco" });
      if (conversation[2] === "messages") {
        const body = route.request().postDataJSON();
        sent.push({ conversation: conversation[1], body });
        return json(
          route,
          { id: `m${sent.length}`, client_message_id: body.client_message_id },
          201,
        );
      }
    }
    const body = known[`${method} ${p}`] ?? known[p];
    if (!body) return false;
    return json(route, typeof body === "function" ? await body() : body);
  };
  return { sent, extra };
}

/** 在 `first` 那一页录第一段，没写完就离开，到 `second` 那一页做 `next`，然后第一段没存成。 */
async function failsFromElsewhere(
  page: Page,
  first: Place,
  second: Place,
  next: () => Promise<void>,
  bodies: Record<string, unknown> = {},
  staysOn: RegExp = url(second),
): Promise<Sent[]> {
  const { sent, extra } = server(bodies);
  await prepare(page, { extra });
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
  await setSlow(page, true);
  await button(page, "说完了").click();
  await page.goBack();
  await expect(page).toHaveURL(/\/me$/);
  await setSlow(page, false);
  await open(page, second);
  await next();
  await letGo(page);
  await expect(panel(page)).toBeVisible();
  // 以前约 1 秒后自己换页。
  await page.waitForTimeout(3000);
  await expect(page).toHaveURL(staysOn);
  await expect(panel(page)).toBeVisible();
  expect(sent).toEqual([]);
  return sent;
}

/** 服务器上正好两条，第一条归给第一页、第二条归给第二页，各是各的内容。 */
async function expectBothSent(
  sent: Sent[],
  page: Page,
  first: Place,
  second: Place,
  typed: boolean,
) {
  await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
  await page.waitForTimeout(1000);
  expect(sent).toHaveLength(2);
  expect(await storedItems(page)).toHaveLength(0);
  const [one, two] = [...sent].sort((a, b) =>
    String(a.body.client_captured_at).localeCompare(String(b.body.client_captured_at)),
  );
  expect(one.conversation).toBe(CONVERSATIONS[first]);
  expect(one.body).toMatchObject({ capture_kind: "voice", client_captured_at: NOW.toISOString() });
  expect(two.conversation).toBe(CONVERSATIONS[second]);
  expect(two.body).toMatchObject(
    typed ? { capture_kind: "text", content: TEXT } : { capture_kind: "voice" },
  );
}

async function recordSecond(page: Page, second: Place) {
  await recordButton(page, second).click();
  await expect(button(page, "说完了")).toBeEnabled();
  await page.waitForTimeout(1200);
}

for (const [first, second] of [
  ["lead", "home"],
  ["home", "lead"],
  ["lead", "lead2"],
] as const) {
  const way = `第一条在${NAMES[first]}、第二条在${NAMES[second]}`;

  test(`${way}，正在打第二条：不换页，字还在，两条都到服务器`, async ({ page }) => {
    const sent = await failsFromElsewhere(page, first, second, async () => {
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
    await expectBothSent(sent, page, first, second, true);
  });

  test(`${way}，正在录第二条：不换页，接着录，两条都到服务器`, async ({ page }) => {
    const sent = await failsFromElsewhere(page, first, second, () => recordSecond(page, second));
    await setFailWrites(page, false);
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    await expect(button(page, "说完了")).toBeEnabled();
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + SECOND_MS);
    await button(page, "说完了").click();
    await expect(button(page, "说完了")).toHaveCount(0);
    await expect(page).toHaveURL(url(second));
    await expectBothSent(sent, page, first, second, false);
  });

  test(`${way}，第二条录完还在写：不换页，写完以后才带回，两条都到服务器`, async ({ page }) => {
    const sent = await failsFromElsewhere(page, first, second, async () => {
      await recordSecond(page, second);
      await setSlow(page, true);
      await button(page, "说完了").click();
    });
    await setFailWrites(page, false);
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + SECOND_MS);
    await letGo(page);
    // 第二条存下了；第一条的面板一直在，约 1 秒后在它自己的那一页上。
    await expect(page).toHaveURL(url(first), { timeout: 10_000 });
    await expect(panel(page)).toBeVisible();
    await expect(shownFor(page, "00:42")).toBeVisible();
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    await expectBothSent(sent, page, first, second, false);
  });

  test(`${way}，正在录的第二条也没存成：先带回第一条那一页，再到第二条那一页`, async ({ page }) => {
    const sent = await failsFromElsewhere(page, first, second, () => recordSecond(page, second));
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + SECOND_MS);
    await setVisibility(page, "hidden");
    await page.waitForTimeout(300);
    await setVisibility(page, "visible");
    await expect(page).toHaveURL(url(first), { timeout: 10_000 });
    await page.waitForTimeout(1300);
    await expect(shownFor(page, "00:42")).toBeVisible();
    await setFailWrites(page, false);
    await button(page, "再存一次").click();
    await expect(shownFor(page, "00:10")).toBeVisible();
    await expect(page).toHaveURL(url(second), { timeout: 10_000 });
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    await expectBothSent(sent, page, first, second, false);
  });
}

for (const how of ["打", "录"] as const)
  test(`第一条是待处理的“改为打字”、正在首页${how}第二条：不换页，两条都到服务器`, async ({
    page,
  }) => {
    const { sent, extra } = server();
    let silent = true;
    await prepare(page, {
      extra: (route, method, p) =>
        silent && p.endsWith("/transient-transcription")
          ? json(route, { status: "succeeded", original_text: "" })
          : silent && p.endsWith("/messages")
            ? json(route, { error: { code: "DOWN", message: "", retryable: true } }, 503)
            : extra(route, method, p),
    });
    await page.goto("/record");
    await startRecording(page);
    await button(page, "说完了").click();
    await expect.poll(async () => (await storedItems(page))[0]?.state).toBe("transcribe_failed");
    silent = false;
    const inbox = page.getByRole("navigation").getByRole("link", { name: /^待处理/ });
    await inbox.click();
    await button(page, "改为打字").click();
    await page.getByLabel("记录内容").fill("第一条的字");
    await setFailWrites(page, true);
    // 写得慢：先占住手机存储，写入排在后面。
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const w = window as unknown as { letGo: () => void };
          let held = true;
          w.letGo = () => (held = false);
          const open = indexedDB.open("ea-device");
          open.onsuccess = () => {
            const tx = open.result.transaction(["items", "chunks"], "readwrite");
            tx.oncomplete = () => open.result.close();
            const again = () => {
              if (held) tx.objectStore("items").count().onsuccess = again;
            };
            again();
            resolve();
          };
        }),
    );
    await button(page, "存下来").click();
    const typing = page.getByRole("dialog", { name: "打字记录" });
    // 正在存的时候后退留在打字屏（EA-DEVICE-06），所以换别的办法离开。
    await page.evaluate(() => history.back());
    await page.waitForTimeout(300);
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(typing).toBeVisible();
    await pushRoute(page, "/record");
    await expect(page).toHaveURL(/\/record$/);
    await expect(typing).toHaveCount(0);
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
    if (how === "打") {
      await typeButton(page, "home").click();
      await page.getByLabel("记录内容").fill(TEXT);
    } else await recordSecond(page, "home");
    await letGo(page);
    await expect(page.getByText(/^没存进手机。/)).toBeVisible();
    await page.waitForTimeout(3000);
    await expect(page).toHaveURL(/\/record$/);
    // 外壳的那一屏在最上面。
    await expect(page.locator("textarea").last()).toHaveValue("第一条的字");
    await setFailWrites(page, false);
    await button(page, "存下来").last().click();
    await expect(page.getByText(/^没存进手机。/)).toHaveCount(0);
    if (how === "打") {
      await expect(page.getByLabel("记录内容")).toHaveValue(TEXT);
      await button(page, "存下来").click();
      await expect(typing).toHaveCount(0);
    } else {
      await button(page, "说完了").click();
      await expect(button(page, "说完了")).toHaveCount(0);
    }
    await expect.poll(() => sent.length, { timeout: 10_000 }).toBe(2);
    await page.waitForTimeout(1000);
    expect(sent.map(({ body }) => body.content).sort()).toEqual(
      ["第一条的字", how === "打" ? TEXT : "Casa Brisa 的 Marco"].sort(),
    );
    expect(await storedItems(page)).toHaveLength(0);
  });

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

test("第一条没存成时正在核对页改文字：不换页，改动还在，后退照常先问", async ({ page }) => {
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
  // 面板开着时后退：留在这一页，录音的面板还在，不叠一个离开面板。
  const leave = page.getByRole("dialog", { name: "改过的文字还没提交" });
  const review = new RegExp(`/inbox/review/${record}$`);
  await page.goBack();
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(review);
  await expect(panel(page)).toBeVisible();
  await expect(leave).toHaveCount(0);
  await expect(text).toHaveValue(TEXT);

  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  await page.waitForTimeout(500);
  await expect(leave).toHaveCount(0);
  await expect(text).toHaveValue(TEXT);
  // 录音存下以后，后退照常先问；仍然离开回到待处理。
  await page.goBack();
  await expect(leave).toBeVisible();
  await expect(page).toHaveURL(review);
  await expect(text).toHaveValue(TEXT);
  await page.waitForTimeout(600); // 面板刚出现的 500 毫秒里按钮不响应（防连点）
  await leave.getByRole("button", { name: "仍然离开" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/inbox$/);
});

/* 设置表单也一样：改到一半不换页；保存成功以后才带回。 */
const TEAM = {
  id: "7ea70000-0000-4000-8000-000000000001",
  name: "展位团队",
  company_name: "",
  company_background: "",
  product_glossary: "",
  updated_at: "2026-02-01T08:00:00Z",
  can_edit: true,
};
const EXHIBITION = {
  id: FAIR,
  name: "法兰克福春季家居展",
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: "2026-03-14",
  default_owner_name: null,
  can_edit: true,
};
const SENDER = { sender_name: "", email_signature: "" };
const FORMS = [
  {
    form: "公司背景与术语",
    path: "/me/company",
    label: "公司英文名",
    api: "/team",
    body: TEAM,
    saved: { ...TEAM, company_name: "Nordwind" },
    save: "保存",
  },
  {
    form: "展会设置",
    path: `/me/exhibitions/${FAIR}`,
    label: "默认负责人",
    api: `/exhibitions/${FAIR}`,
    body: EXHIBITION,
    saved: { ...EXHIBITION, default_owner_name: "Nordwind" },
    save: "保存设置",
  },
  {
    form: "发件人资料",
    path: "/me/sender",
    label: "英文姓名",
    api: "/profile",
    body: SENDER,
    saved: { ...SENDER, sender_name: "Nordwind" },
    save: "保存",
  },
  { form: "新建展会", path: "/me/exhibitions/new", label: "展会名称" },
];

for (const { form, path, label, api, body, saved, save } of FORMS) {
  const at = new RegExp(`${path}$`);
  const known = api ? { [`GET ${api}`]: body } : {};

  test(`第一条没存成时正在改“${form}”：不换页，改动还在`, async ({ page }) => {
    const field = page.getByLabel(label);
    await failsFromElsewhere(
      page,
      "home",
      "home",
      async () => {
        await pushRoute(page, path);
        await field.fill("Nordwind");
      },
      known,
      at,
    );
    await setFailWrites(page, false);
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    await expect(field).toHaveValue("Nordwind");
    await expect(page).toHaveURL(at);
  });

  if (!api || !save) continue;
  test(`“${form}”正在保存时第一条没存成：保存成功以后才带回`, async ({ page }) => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const sent = await failsFromElsewhere(
      page,
      "home",
      "home",
      async () => {
        await pushRoute(page, path);
        await page.getByLabel(label).fill("Nordwind");
        await button(page, save).click();
      },
      { ...known, [`PATCH ${api}`]: () => answered.then(() => saved) },
      at,
    );
    answer();
    await expect(page).toHaveURL(/\/record$/, { timeout: 10_000 });
    await expect(panel(page)).toBeVisible();
    await setFailWrites(page, false);
    await button(page, "再存一次").click();
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(() => sent.length).toBe(1);
  });
}

test("“发件人资料”改过又改回原值：没有修改了，照常带回", async ({ page }) => {
  const field = page.getByLabel("英文姓名");
  const sent = await failsFromElsewhere(
    page,
    "home",
    "home",
    async () => {
      await pushRoute(page, "/me/sender");
      await field.fill("Nordwind");
      await field.fill("");
      await expect(field).toHaveValue("");
    },
    { "GET /profile": SENDER },
    /\/record$/,
  );
  await setFailWrites(page, false);
  await button(page, "再存一次").click();
  await expect(panel(page)).toHaveCount(0);
  await expect.poll(() => sent.length).toBe(1);
});

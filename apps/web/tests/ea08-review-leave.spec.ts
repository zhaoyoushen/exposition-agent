import { expect, test, type Page } from "./support/test";
import path from "node:path";
import { apiError, json, shoot, stub, USER_ID } from "./support/shell-stub";

/*
 * 核对文字页：有改过的文字时离开要先问（用 playwright.ea08.config.ts 运行；后端是替身，数据虚构）。
 * 三个出口（浏览器后退、稍后、“‹ 待处理”）乘以两种状态（还没提交、没能确认），加上提交进行中、
 * 提交成功去下一条、刷新提示。加 SCREENSHOTS=1 时写截图 08、09。
 */
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/m1-review-edits");
const FIRST = "a0000000-0000-4000-8000-000000000001";
const SECOND = "a0000000-0000-4000-8000-000000000002";
const TEXT: Record<string, string> = {
  [FIRST]: "西班牙瓦伦西亚 卡萨布里萨，联系人马可",
  [SECOND]: "波兰罗兹 虚构家居店，要硅胶收纳盒",
};
const EDITED = "西班牙瓦伦西亚 Casa Brisa，联系人 Marco";

const NORMAL = { title: "改过的文字还没提交", body: "现在离开，改过的文字不会保存。" };
const UNCLEAR = {
  title: "没能确认是否提交成功",
  body: "现在离开的话，如果这次没有提交成功，改过的文字不会保存。",
};

type Submit = 202 | 409 | 503 | Promise<void>;

/** 从待处理点进第一条（同一文档内导航，和真实使用一样）。 */
async function openFromInbox(
  page: Page,
  plan: { submits?: Submit[]; receipts?: ("done" | "not_done" | "fail" | Promise<void>)[] } = {},
) {
  const { submits = [], receipts = [] } = plan;
  const state = { list: [FIRST, SECOND], reads: 0 };
  let sent: string[] = [];
  /** 服务器处理了最近一次提交的记录：它们不再待处理（提交成功，或查回执得知已处理）。 */
  const processed = () => {
    state.list = state.list.filter((id) => !sent.includes(id));
  };
  await stub(page, async (route, method, p) => {
    if (p === "/me/pending") {
      state.reads += 1;
      return json(route, {
        retry: [],
        review: state.list.map((id) => ({
          id,
          content: TEXT[id],
          original_content: TEXT[id],
          capture_kind: "voice",
          captured_at: "2026-03-12T08:58:00Z",
          created_by: USER_ID,
          created_by_name: "王小雨",
          is_mine: true,
          resolution: "needs_selection",
        })),
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: state.list.length,
        exhibition_timezone: "Europe/Berlin",
      });
    }
    if (p === "/me/pending/review" && method === "POST") {
      const { records } = route.request().postDataJSON() as { records: { message_id: string }[] };
      sent = records.map((item) => item.message_id);
      let next = submits.shift() ?? 202;
      if (typeof next !== "number") {
        await next;
        next = 202;
      }
      if (next !== 202) return apiError(route, next, "UNAVAILABLE", "x");
      processed();
      return json(route, { records: [] }, 202);
    }
    if (p === "/sync/receipts") {
      let next = receipts.shift() ?? "fail";
      if (typeof next !== "string") {
        await next;
        next = "done";
      }
      if (next === "fail") return apiError(route, 503, "UNAVAILABLE", "x");
      const { client_ids } = route.request().postDataJSON() as { client_ids: string[] };
      if (next === "done") processed();
      return json(route, { accepted: next === "done" ? client_ids : [] });
    }
    return false;
  });
  await page.goto("/inbox");
  await openRecord(page, FIRST);
  return state;
}

async function openRecord(page: Page, id: string) {
  await page.getByRole("link", { name: TEXT[id] }).click();
  await expect(page).toHaveURL(new RegExp(`/inbox/review/${id}$`));
  await expect(text(page)).toHaveValue(TEXT[id]);
}

const text = (page: Page) => page.getByLabel("记录文字");
const button = (page: Page, name: string) => page.getByRole("button", { name });
const panel = (page: Page, title: string) => page.getByRole("dialog", { name: title });
/** 面板刚出现的 500 毫秒里“留在这里”“仍然离开”不响应（防连点）；测试里等过去再点。 */
const settle = (page: Page) => page.waitForTimeout(600);
const onFirst = new RegExp(`/inbox/review/${FIRST}$`);
const onSecond = new RegExp(`/inbox/review/${SECOND}$`);

/** 后退守卫条目（use-back-guard.ts 的标记）在历史最上面。 */
const guardOnTop = (page: Page) =>
  page.evaluate(() =>
    Boolean((window.history.state as Record<string, unknown> | null)?.__eaLeaveGuard),
  );

async function edit(page: Page) {
  await text(page).fill(EDITED);
  await expect.poll(() => guardOnTop(page)).toBe(true);
}

/** 改文字、提交、查询也失败：停在“没能确认是否提交成功”。 */
async function reachUnclear(page: Page) {
  await edit(page);
  await button(page, "文字没问题，开始整理").click();
  await expect(button(page, "重新确认")).toBeEnabled();
}

const TRIGGERS: [string, (page: Page) => Promise<unknown>][] = [
  ["浏览器后退", (page) => page.goBack()],
  ["稍后", (page) => button(page, "稍后").click()],
  ["返回条", (page) => page.getByRole("link", { name: "返回待处理" }).click()],
];

/** 会不会弹出浏览器自己的“离开此网站？”：直接发一个可取消的 beforeunload，看有没有被拦下。 */
const reloadPrompts = (page: Page) =>
  page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));

for (const [state, words] of [
  ["还没提交", NORMAL],
  ["没能确认", UNCLEAR],
] as const) {
  for (const [name, leave] of TRIGGERS) {
    test(`${state}、改过文字，${name}：打开面板；四种留下都不丢；仍然离开回到待处理`, async ({
      page,
    }) => {
      await openFromInbox(page, { submits: [503] });
      if (state === "没能确认") await reachUnclear(page);
      else await edit(page);
      const sheet = panel(page, words.title);

      const stays: [string, () => Promise<unknown>][] = [
        ["留在这里", () => sheet.getByRole("button", { name: "留在这里" }).click()],
        ["关闭", () => sheet.getByRole("button", { name: "关闭" }).click()],
        ["Esc", () => page.keyboard.press("Escape")],
        ["遮罩", () => page.mouse.click(20, 20)],
      ];
      for (const [how, stay] of stays) {
        await leave(page);
        await expect(sheet, how).toBeVisible();
        await expect(sheet.getByText(words.body, { exact: true })).toBeVisible();
        await expect(sheet.getByRole("button", { name: "关闭" })).toBeFocused();
        await expect(sheet.getByRole("button")).toHaveText(["关闭", "留在这里", "仍然离开"]);
        // “关闭”、Esc、遮罩马上就能用。
        if (how === "留在这里") await settle(page);
        await stay();
        await expect(sheet, how).toBeHidden();
        await expect(page).toHaveURL(onFirst);
        await expect(text(page)).toHaveValue(EDITED);
        await expect.poll(() => guardOnTop(page)).toBe(true);
      }

      await leave(page);
      if (name === "稍后")
        await shoot(page, SHOT_DIR, state === "没能确认" ? "09-leave-unclear" : "08-leave-edited");
      await settle(page);
      await sheet.getByRole("button", { name: "仍然离开" }).click();
      await expect(page).toHaveURL(/\/inbox$/);
      await page.waitForTimeout(1000);
      await expect(page).toHaveURL(/\/inbox$/);
      await expect(page.getByRole("dialog")).toHaveCount(0);
    });
  }
}

/*
 * “仍然离开”正好在“稍后”原来的位置上：连点“稍后”，第二下不能落成“仍然离开”（Designer 必须改）。
 * 每一下都点同一个坐标上最前面的那个元素，和手指一样不管它是什么。间隔在页面里计时：从测试这边一下一下发，
 * WebKit 上“300 毫秒”实际会变成 500 多毫秒。
 */
const tapInPlace = (page: Page, x: number, y: number, taps: number, gap: number) =>
  page.evaluate(
    async ([px, py, count, wait]) => {
      for (let i = 0; i < count; i += 1) {
        if (i) await new Promise((resolve) => setTimeout(resolve, wait));
        (document.elementFromPoint(px, py) as HTMLElement).click();
      }
    },
    [x, y, taps, gap] as const,
  );

for (const viewport of [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
])
  for (const [state, words] of [
    ["还没提交", NORMAL],
    ["没能确认", UNCLEAR],
  ] as const)
    test(`${state}，${viewport.width}×${viewport.height}：连点两下、三下“稍后”，面板开着、文字还在；过后仍然离开照常`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await openFromInbox(page, { submits: [503] });
      if (state === "没能确认") await reachUnclear(page);
      else await edit(page);
      const sheet = panel(page, words.title);
      const box = (await button(page, "稍后").boundingBox())!;
      const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
      for (const taps of [2, 3])
        for (const gap of [60, 150, 300]) {
          await tapInPlace(page, ...at, taps, gap);
          await page.waitForTimeout(700);
          await expect(page, `${taps} 下，间隔 ${gap}`).toHaveURL(onFirst);
          await expect(sheet, `${taps} 下，间隔 ${gap}`).toBeVisible();
          await expect(text(page)).toHaveValue(EDITED);
          await sheet.getByRole("button", { name: "关闭" }).click();
          await expect(sheet).toBeHidden();
        }
      await page.touchscreen.tap(...at);
      await expect(sheet).toBeVisible();
      await settle(page);
      await sheet.getByRole("button", { name: "仍然离开" }).tap();
      await expect(page).toHaveURL(/\/inbox$/);
    });

for (const [name, leave] of TRIGGERS)
  test(`没有改文字（只改了归属），${name}：马上离开，没有面板也没有提示`, async ({ page }) => {
    await openFromInbox(page);
    await page.getByText("只是展会笔记，不是客户").click();
    expect(await reloadPrompts(page)).toBe(false);
    await leave(page);
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

test("改了又改回原值：等守卫退掉后一次后退就离开", async ({ page }) => {
  await openFromInbox(page);
  await edit(page);
  await text(page).fill(TEXT[FIRST]);
  await expect.poll(() => guardOnTop(page)).toBe(false);
  expect(await reloadPrompts(page)).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

for (const loaded of [false, true])
  for (const how of ["提交", "重新确认"])
    test(`${how}成功${loaded ? "（下一条已经打开过）" : ""}：到下一条，一秒后还在，不弹面板；下一条提交后照样离开`, async ({
      page,
    }) => {
      await openFromInbox(
        page,
        how === "提交" ? {} : { submits: [503], receipts: ["fail", "done"] },
      );
      if (loaded) {
        await page.goBack();
        await openRecord(page, SECOND);
        await page.goBack();
        await openRecord(page, FIRST);
      }
      if (how === "重新确认") {
        await reachUnclear(page);
        await button(page, "重新确认").click();
      } else {
        await edit(page);
        await button(page, "文字没问题，开始整理").click();
      }
      await expect(page).toHaveURL(onSecond);
      await expect(text(page)).toHaveValue(TEXT[SECOND]);
      await page.waitForTimeout(1200);
      await expect(page).toHaveURL(onSecond);
      await expect(text(page)).toHaveValue(TEXT[SECOND]);
      await expect(text(page)).toBeEditable();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(await reloadPrompts(page)).toBe(false);
      // 下一条是新的一页：它自己的守卫照常工作。
      await edit(page);
      await page.goBack();
      const sheet = panel(page, NORMAL.title);
      await expect(sheet).toBeVisible();
      // “用户还在这一页”记的是下一条的地址，不是第一条的：再提交一次也要能自动离开（EA-DEVICE-07）。
      await settle(page);
      await sheet.getByRole("button", { name: "留在这里" }).click();
      await expect(sheet).toBeHidden();
      await button(page, "文字没问题，开始整理").click();
      await expect(page).toHaveURL(/\/inbox$/);
      await page.waitForTimeout(1200);
      await expect(page).toHaveURL(/\/inbox$/);
    });

for (const how of ["提交", "重新确认"])
  test(`正在${how}时后退、点返回条：留在这一页，不开面板；完成后照常去下一条`, async ({ page }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    await openFromInbox(
      page,
      how === "提交" ? { submits: [held] } : { submits: [503], receipts: ["fail", held] },
    );
    if (how === "重新确认") {
      await reachUnclear(page);
      await button(page, "重新确认").click();
    } else {
      await edit(page);
      await button(page, "文字没问题，开始整理").click();
    }
    const working = button(page, how === "提交" ? "正在提交…" : "正在确认…");
    await expect(working).toBeVisible();
    for (const [, leave] of [TRIGGERS[0], TRIGGERS[2], TRIGGERS[0]]) {
      await leave(page);
      await page.waitForTimeout(300);
      await expect(page).toHaveURL(onFirst);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(text(page)).toHaveValue(EDITED);
      await expect(working).toBeVisible();
    }
    expect(await reloadPrompts(page)).toBe(true);
    release();
    await expect(page).toHaveURL(onSecond);
    await page.waitForTimeout(1200);
    await expect(page).toHaveURL(onSecond);
  });

/*
 * 守卫条目在“没有要保住的内容”之后还会留 400ms（use-back-guard.ts）。这段时间里马上离开，
 * 不能被它自己的后退带回来（WebKit 上 6 次里出现过 2 次）。
 */
test("刚变成“已经处理过了”就点回到待处理：一秒后还在待处理", async ({ page }) => {
  const state = await openFromInbox(page);
  await edit(page);
  state.list = [SECOND];
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await button(page, "回到待处理").click();
  await expect(page).toHaveURL(/\/inbox$/);
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/inbox$/);
});

for (const [name, leave] of TRIGGERS.slice(1))
  test(`刚改回原值就点${name}：马上离开，一秒后还在待处理`, async ({ page }) => {
    await openFromInbox(page);
    await edit(page);
    await text(page).fill(TEXT[FIRST]);
    await leave(page);
    await expect(page).toHaveURL(/\/inbox$/);
    await page.waitForTimeout(1000);
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

test("刷新：还没提交、没能确认、已经处理过了三种情况提示，没改时不提示", async ({ page }) => {
  const state = await openFromInbox(page, { submits: [503], receipts: ["fail", "not_done"] });
  expect(await reloadPrompts(page)).toBe(false);
  await edit(page);
  expect(await reloadPrompts(page)).toBe(true);
  await button(page, "文字没问题，开始整理").click();
  await expect(button(page, "重新确认")).toBeEnabled();
  expect(await reloadPrompts(page)).toBe(true);
  await button(page, "重新确认").click();
  await expect(button(page, "再提交一次")).toBeVisible();

  state.list = [SECOND];
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByText("这条记录已经处理过了")).toBeVisible();
  expect(await reloadPrompts(page)).toBe(true);

  // 真的刷新一次：浏览器自己的提示出现，取消后文字还在。先等守卫条目退完：正在退的那一刻
  // 刷新或离开会和它撞上（架构师记下的 use-back-guard.ts 已知弱点，不在这里修）。
  await expect.poll(() => guardOnTop(page)).toBe(false);
  await page.waitForTimeout(300);
  const shown = page.waitForEvent("dialog");
  void page.evaluate(() => window.location.reload()).catch(() => undefined);
  const dialog = await shown;
  expect(dialog.type()).toBe("beforeunload");
  await dialog.dismiss();
  await expect(text(page)).toHaveValue(EDITED);

  await button(page, "回到待处理").click();
  await expect(page).toHaveURL(/\/inbox$/);
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/inbox$/);
});

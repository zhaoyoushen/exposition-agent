import { expect, test, type BrowserContext, type Page } from "./support/test";
import { json } from "./support/shell-stub";
import {
  expireStored,
  goOffline,
  installLogin,
  pill,
  record,
  save,
  shoot,
  type,
  type LoginBackend,
} from "./support/login-stub";
import { breakableStorage, setFailWrites, startRecording } from "./support/write-failed";

/*
 * 重新打开以后当前展会是哪一个、内容记到哪一个（EA-M1A-04，QA D-3，PO 和架构师 2027-01-01）。
 * 用 playwright.ea08.config.ts 运行。后端是替身，auth-js、IndexedDB、时钟是真的；日期按今天算。
 */
const TYPED = "Marco，要竹制砧板";
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toLocaleDateString("en-CA", {
    timeZone: "Europe/Berlin",
  });
const fair = (n: number, name: string, from: number, to: number) => ({
  id: `e1a0c0de-0000-4000-8000-0000000000${n}`,
  name,
  timezone: "Europe/Berlin",
  start_date: day(from),
  end_date: day(to),
  default_owner_name: null,
  can_edit: true,
});
const A = fair(11, "柏林甲展", -1, 3);
const B = fair(12, "柏林乙展", -1, 3);
const ENDED = fair(13, "昨天结束的展", -4, -1);
const TODAY = fair(14, "今天开始的展", 0, 3);

type Backend = LoginBackend & {
  fairs: ReturnType<typeof fair>[];
  last: string;
  /** 收下的内容：记到哪个展会、写了什么。 */
  saved: { fair: string; content: string }[];
};

async function install(context: BrowserContext, fairs: Backend["fairs"]): Promise<Backend> {
  const login = await installLogin(context, {
    card: { recipient: "own_server", name: "", outside_mainland_china: false },
  });
  const state = Object.assign(login, { fairs, last: fairs[0].id, saved: [] }) as Backend;
  state.extra = (route, method, p) => {
    if (p === "/profile") {
      if (method === "PATCH") state.last = route.request().postDataJSON().last_exhibition_id;
      return json(route, { sender_name: "Amy", last_exhibition_id: state.last });
    }
    if (p === "/exhibitions") return json(route, { items: state.fairs, next_offset: null });
    const one = /^\/exhibitions\/([^/]+)(\/conversation)?$/.exec(p);
    // 每个展会的随手记会话用展会自己的编号，提交时就看得出记到了哪里。
    if (one?.[2]) return json(route, { id: one[1], messages: [] });
    if (one)
      return json(
        route,
        state.fairs.find((item) => item.id === one[1]),
      );
    const talk = /^\/conversations\/([^/]+)\/(.+)$/.exec(p);
    if (talk?.[2] === "transient-transcription")
      return json(route, { status: "succeeded", original_text: "录音的字" });
    if (talk?.[2] === "transient-card-recognition")
      return json(route, { status: "succeeded", original_text: "名片的字" });
    if (talk?.[2] === "messages" && method === "POST") {
      const body = route.request().postDataJSON();
      const name = state.fairs.find((item) => item.id === talk[1])?.name ?? talk[1];
      state.saved.push({ fair: name, content: body.content });
      return json(route, { id: "m1", client_message_id: body.client_message_id }, 201);
    }
    return false;
  };
  return state;
}

const current = (page: Page, name: string) =>
  page.getByRole("button", { name: new RegExp(`当前展会：${name}`) });
const foreground = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

test.describe("切换展会以后关掉页面，再打开", () => {
  for (const [how, expired, offline] of [
    ["令牌过期，换新的要 4.5 秒", true, false],
    ["令牌过期，没有网络", true, true],
    ["令牌没过期，没有网络", false, true],
  ] as const)
    test(`${how}：还是切换后的展会，内容记到它里面，登录恢复后不变`, async ({ page, context }) => {
      const state = await install(context, [A, B]);
      await page.goto("/record");
      await current(page, A.name).click();
      await page
        .getByRole("dialog", { name: "切换展会" })
        .getByRole("button", { name: new RegExp(B.name) })
        .click();
      await expect(current(page, B.name)).toBeVisible();
      if (expired) await expireStored(page);
      if (offline) goOffline(state);
      else state.refreshMs = 4_500;
      await page.close();

      const reopened = await context.newPage();
      await reopened.goto("/record");
      await expect(record(reopened)).toBeVisible({ timeout: 8_000 });
      await expect(current(reopened, B.name)).toBeVisible();
      await type(reopened, TYPED);
      await save(reopened);
      await expect(current(reopened, B.name)).toBeVisible();

      state.refresh = "ok";
      state.api = "ok";
      // 刚存下的那一下胶囊可能还是“已全部上传”，所以等服务器收到。
      await expect.poll(() => state.saved, { timeout: 40_000 }).toHaveLength(1);
      await expect(pill(reopened)).toHaveText("已全部上传", { timeout: 40_000 });
      expect(state.saved).toEqual([{ fair: B.name, content: TYPED }]);
      await foreground(reopened);
      await reopened.waitForTimeout(1_000);
      await expect(current(reopened, B.name)).toBeVisible();
      expect(state.last).toBe(B.id);
    });
});

test.describe("两个标签页都在甲展，一页切到乙展，旧的那页回到前台，再都关掉", () => {
  for (const [how, offline] of [
    ["换新的要 4.5 秒", false],
    ["没有网络", true],
  ] as const)
    test(`令牌过期，${how}：重新打开是乙展，内容记到它里面`, async ({ page, context }) => {
      const state = await install(context, [A, B]);
      await page.goto("/record");
      await expect(current(page, A.name)).toBeVisible();
      const other = await context.newPage();
      await other.goto("/record");
      await current(other, A.name).click();
      await other
        .getByRole("dialog", { name: "切换展会" })
        .getByRole("button", { name: new RegExp(B.name) })
        .click();
      await expect(current(other, B.name)).toBeVisible();
      state.calls = [];
      await foreground(page);
      await expect
        .poll(() => state.calls.some((call) => /^GET \/exhibitions/.test(call)))
        .toBe(true);
      await page.waitForTimeout(1_000);
      await expect(current(page, A.name)).toBeVisible(); // 旧的那页自己不换，和 main 一样
      await expireStored(page);
      if (offline) goOffline(state);
      else state.refreshMs = 4_500;
      await page.close();
      await other.close();

      const reopened = await context.newPage();
      await reopened.goto("/record");
      await expect(current(reopened, B.name)).toBeVisible({ timeout: 8_000 });
      await type(reopened, TYPED);
      await save(reopened);
      state.refresh = "ok";
      state.api = "ok";
      // 刚存下的那一下胶囊可能还是“已全部上传”，所以等服务器收到。
      await expect.poll(() => state.saved, { timeout: 40_000 }).toHaveLength(1);
      await expect(pill(reopened)).toHaveText("已全部上传", { timeout: 40_000 });
      expect(state.saved).toEqual([{ fair: B.name, content: TYPED }]);
      await expect(current(reopened, B.name)).toBeVisible();
    });
});

const SAVED = "已存到手机，可以接待下一位了。";
/** 记下一条提示每次出现了多久（毫秒）。打开页面之前调用。 */
const watchNotice = (page: Page, text: string) =>
  page.addInitScript((wanted) => {
    const times: number[] = [];
    Object.assign(window, { noticeTimes: times });
    let since: number | null = null;
    new MutationObserver(() => {
      const shown = [...document.querySelectorAll("[role=status]")].some((item) =>
        item.textContent?.includes(wanted),
      );
      if (shown && since === null) since = performance.now();
      if (!shown && since !== null) {
        times.push(performance.now() - since);
        since = null;
      }
    }).observe(document, { childList: true, subtree: true, characterData: true });
  }, text);
const noticeTimes = (page: Page) =>
  page.evaluate(() => (window as unknown as { noticeTimes: number[] }).noticeTimes);
/** 正在记的时候登录恢复，等外壳读完。 */
async function recoverInUse(page: Page, state: Backend) {
  state.calls = [];
  state.refresh = "ok";
  state.api = "ok";
  await expect
    .poll(() => state.calls.some((call) => call.startsWith("GET /profile")), { timeout: 40_000 })
    .toBe(true);
  await page.waitForTimeout(1_000);
}
/** 切到后台、回到前台。浏览器自动化没有真的后台。 */
const visibility = (page: Page, value: "hidden" | "visible") =>
  page.evaluate((next) => {
    Object.defineProperty(document, "visibilityState", { value: next, configurable: true });
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  }, value);

const stop = (page: Page) => page.getByRole("button", { name: "说完了" }).click();
async function takeCard(page: Page) {
  const photo = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 540;
    canvas.getContext("2d")!.fillText("Lena Vogt", 100, 100);
    return canvas.toDataURL("image/png").split(",")[1];
  });
  await page.getByTestId("card-camera").setInputFiles({
    name: "card.png",
    mimeType: "image/png",
    buffer: Buffer.from(photo, "base64"),
  });
}

test.describe("副本里只有昨天结束的展会，正在记时登录恢复", () => {
  type Kind = {
    name: string;
    start: (page: Page) => Promise<void>;
    finish: (page: Page) => Promise<void>;
    /** 存下以后还没完：拍完名片那一屏可以接着给同一张名片补一句。 */
    follow?: (page: Page) => Promise<void>;
    content: string[];
  };
  const card = (exit: string, added: string[], follow: NonNullable<Kind["follow"]>): Kind => ({
    name: `拍名片，${exit}`,
    start: async (page) => {
      await page.getByRole("button", { name: /拍名片/ }).click();
      await expect(page.getByRole("button", { name: "拍照" })).toBeVisible();
    },
    finish: takeCard,
    follow,
    content: ["名片的字", ...added],
  });
  const kinds: Kind[] = [
    { name: "打字", start: (page) => type(page, TYPED), finish: save, content: [TYPED] },
    { name: "录音", start: startRecording, finish: stop, content: ["录音的字"] },
    card("打字补充", [TYPED], async (page) => {
      await page.getByRole("button", { name: /打字补充/ }).click();
      await page.getByLabel("记录内容").fill(TYPED);
      await save(page);
    }),
    card("说说需求", ["录音的字"], async (page) => {
      await startRecording(page, /说说需求/);
      await stop(page);
    }),
    card("先这样，接待下一位", [], (page) =>
      page.getByRole("button", { name: "先这样，接待下一位" }).click(),
    ),
    card("返回", [], (page) => page.getByRole("button", { name: "返回", exact: true }).click()),
    {
      name: "打的字没存进手机",
      start: async (page) => {
        await type(page, TYPED);
        await setFailWrites(page, true);
        await save(page);
        await expect(page.getByRole("alert").filter({ hasText: /没存/ })).toBeVisible();
        await setFailWrites(page, false);
      },
      finish: save,
      content: [TYPED],
    },
  ];
  for (const kind of kinds)
    test(`${kind.name}：记到原来的展会，存下以后才换成今天的`, async ({
      page,
      context,
    }, testInfo) => {
      test.skip(
        /录音|说说需求/.test(kind.name) && testInfo.project.name !== "android-pixel",
        "要假的麦克风，只在 Chromium 上",
      );
      await breakableStorage(page);
      const state = await install(context, [ENDED]);
      await page.goto("/record");
      await expect(current(page, ENDED.name)).toBeVisible();
      await expireStored(page);
      goOffline(state);
      await page.reload();
      await expect(current(page, ENDED.name)).toBeVisible({ timeout: 8_000 });
      await kind.start(page);

      state.fairs = [ENDED, TODAY];
      state.calls = [];
      state.refresh = "ok";
      state.api = "ok";
      // 登录恢复、外壳读完了，还在记：不能换。
      await expect
        .poll(() => state.calls.some((call) => call.startsWith("GET /profile")), {
          timeout: 40_000,
        })
        .toBe(true);
      await page.waitForTimeout(1_000);
      expect(state.last).toBe(ENDED.id);

      await kind.finish(page);
      if (kind.follow) {
        // 这一屏还能给同一张名片补一句：补的要和名片在同一个展会，所以停在这里时也不换。
        await expect(page.getByRole("heading", { name: "名片已存到手机" })).toBeVisible();
        await page.waitForTimeout(1_500);
        expect(state.last).toBe(ENDED.id);
        await kind.follow(page);
      }
      await expect(current(page, TODAY.name)).toBeVisible({ timeout: 10_000 });
      await expect.poll(() => state.last).toBe(TODAY.id);
      await expect.poll(() => state.saved, { timeout: 20_000 }).toHaveLength(kind.content.length);
      expect(state.saved).toEqual(kind.content.map((content) => ({ fair: ENDED.name, content })));
    });

  for (const kind of kinds.filter((one) => /^(打字|录音|拍名片，打字补充|打的字)/.test(one.name)))
    test(`${kind.name}：存下后首页换成“先选一个展会”，“已存到手机”照样显示 4 秒，只一次`, async ({
      page,
      context,
    }, testInfo) => {
      test.skip(
        kind.name === "录音" && testInfo.project.name !== "android-pixel",
        "要假的麦克风，只在 Chromium 上",
      );
      await breakableStorage(page);
      await watchNotice(page, SAVED);
      const state = await openFromCopy(page, context, ENDED, [A, TODAY]);
      await kind.start(page);
      await recoverInUse(page, state);
      await kind.finish(page);
      await kind.follow?.(page);
      await expect(none(page)).toBeVisible({ timeout: 3_000 });
      await expect(page.getByText("先选一个展会")).toBeVisible();
      await expect(page.getByText(SAVED)).toBeVisible();
      if (kind.name === "打字") await shoot(page, "29-saved-choose");
      await page.waitForTimeout(5_000);
      const shown = await noticeTimes(page);
      expect(shown).toHaveLength(1);
      expect(shown[0]).toBeGreaterThan(3_800);
      expect(shown[0]).toBeLessThan(4_500);
    });

  test("录音被打断：登录恢复后在“先选一个展会”上还在，选完回到首页也在，点“知道了”才消失", async ({
    page,
    context,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
    const state = await openFromCopy(page, context, ENDED, [A, TODAY]);
    await startRecording(page);
    await visibility(page, "hidden");
    const cut = page.getByRole("status").filter({ hasText: /录音被打断，已存下/ });
    await expect(cut).toBeVisible();
    state.refresh = "ok";
    state.api = "ok";
    await visibility(page, "visible");
    await expect(none(page)).toBeVisible({ timeout: 40_000 });
    await page.waitForTimeout(4_500);
    await expect(cut).toBeVisible();
    await shoot(page, "30-interrupted-choose");
    await page.getByRole("main").getByRole("button", { name: "选择展会" }).click();
    await page
      .getByRole("dialog", { name: "选择展会" })
      .getByRole("button", { name: new RegExp(TODAY.name) })
      .click();
    await expect(current(page, TODAY.name)).toBeVisible();
    await expect(cut).toBeVisible();
    await cut.getByRole("button", { name: "知道了" }).click();
    await expect(cut).toHaveCount(0);
  });
});

const SOON = fair(15, "下周开始的展", 5, 8);
const UNDATED = { ...fair(16, "没填日期的展", 0, 0), start_date: null, end_date: null };
const LONG = { ...ENDED, name: "法兰克福国际春季家居用品与厨房餐具及礼品装饰博览会第二展区" };
type Fair = Backend["fairs"][number] | typeof UNDATED;

/** 联网打开过一次，再在登录过期、没有网络时打开。`last` 是最后选的。 */
async function openFromCopy(page: Page, context: BrowserContext, last: Fair, others: Fair[]) {
  const state = await install(context, [last, ...others] as Backend["fairs"]);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /当前展会|还没有当前展会/ })).toBeVisible();
  await page.waitForTimeout(500); // 副本写进手机
  await expireStored(page);
  goOffline(state);
  await page.reload();
  await expect(record(page)).toBeVisible({ timeout: 8_000 });
  return state;
}
const none = (page: Page) => page.getByRole("button", { name: /还没有当前展会/ });
/** 顶部条第二行完整显示，没有省略号。 */
const notCut = (page: Page, text: string) =>
  page
    .getByText(text, { exact: true })
    .evaluate((line) => line.scrollWidth <= line.clientWidth)
    .then((whole) => expect(whole).toBe(true));

test.describe("今天有两个展会在展期内，最后选的不在", () => {
  test("离线时记到最后选的；登录恢复后打完字才请用户选；没选又断网重开还能记；选了以后记到选的", async ({
    page,
    context,
  }) => {
    const state = await openFromCopy(page, context, ENDED, [A, TODAY]);
    await expect(current(page, `${ENDED.name}，已结束 · 先记到这里`)).toBeVisible();
    await type(page, "第一条");
    state.calls = [];
    state.refresh = "ok";
    state.api = "ok";
    await expect
      .poll(() => state.calls.some((call) => call.startsWith("GET /profile")), { timeout: 40_000 })
      .toBe(true);
    await page.waitForTimeout(1_000);
    await save(page);
    await expect(none(page)).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("main").getByRole("button", { name: "选择展会" })).toBeVisible();
    await expect(record(page)).toHaveCount(0);
    await expect(page.getByText(/先记到这里/)).toHaveCount(0);
    await expect.poll(() => state.saved.length, { timeout: 20_000 }).toBe(1);
    await shoot(page, "26-online-choose");

    state.api = "offline";
    await page.reload();
    await expect(current(page, `${ENDED.name}，已结束 · 先记到这里`)).toBeVisible({
      timeout: 12_000,
    });
    await type(page, "第二条");
    await save(page);
    state.api = "ok";
    await expect.poll(() => state.saved.length, { timeout: 40_000 }).toBe(2);
    await expect(none(page)).toBeVisible({ timeout: 40_000 });
    await none(page).click();
    await page
      .getByRole("dialog", { name: "选择展会" })
      .getByRole("button", { name: new RegExp(TODAY.name) })
      .click();
    await expect(current(page, TODAY.name)).toBeVisible();
    await type(page, "第三条");
    await save(page);
    await expect.poll(() => state.saved.length, { timeout: 20_000 }).toBe(3);
    expect(state.saved).toEqual([
      { fair: ENDED.name, content: "第一条" },
      { fair: ENDED.name, content: "第二条" },
      { fair: TODAY.name, content: "第三条" },
    ]);
  });

  for (const [shot, chosen, text] of [
    ["20-ended", ENDED, "已结束 · 先记到这里"],
    ["21-not-started", SOON, "还没开始 · 先记到这里"],
    ["22-undated", UNDATED, "没填日期 · 先记到这里"],
  ] as const)
    test(`顶部条：${text}，360 宽放得下`, async ({ page, context }) => {
      test.setTimeout(120_000);
      await openFromCopy(page, context, chosen, [A, TODAY]);
      await page.setViewportSize({ width: 360, height: 640 });
      await expect(current(page, `${chosen.name}，${text}，点按切换展会`)).toBeVisible();
      await context.setOffline(true);
      await expect(pill(page)).toHaveText("离线");
      await notCut(page, text);
      await shoot(page, `${shot}-offline`);
      await context.setOffline(false);
      for (let n = 1; n <= 12; n += 1) {
        await type(page, `第 ${n} 条`);
        await save(page);
        await expect(pill(page)).toHaveText(`${n} 条未上传`);
        if (n !== 2 && n !== 12) continue;
        await notCut(page, text);
        await expect(page.getByText(/已存到手机/)).toHaveCount(0, { timeout: 10_000 });
        await shoot(page, `${shot}-${n}-left`);
      }
    });

  test("顶部条：名字很长只截第一行；待处理、客户页一样；切换面板里仍写日期", async ({
    page,
    context,
  }) => {
    await openFromCopy(page, context, LONG, [A, TODAY]);
    await page.setViewportSize({ width: 360, height: 640 });
    const text = "已结束 · 先记到这里";
    await notCut(page, text);
    await shoot(page, "23-long-name");
    await current(page, LONG.name).click();
    const sheet = page.getByRole("dialog", { name: "切换展会" });
    await expect(sheet.getByText(/^已结束 · .*月.*日$/)).toBeVisible();
    await expect(sheet.getByText(/先记到这里/)).toHaveCount(0);
    await shoot(page, "24-switcher");
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    for (const [name, shot] of [
      ["待处理", "25-inbox"],
      ["客户", "25-leads"],
    ]) {
      const link = page.getByRole("navigation").getByRole("link", { name: new RegExp(`^${name}`) });
      await link.click();
      await expect(link).toHaveAttribute("aria-current", "page");
      await expect(page.getByText(text, { exact: true })).toBeVisible();
      await shoot(page, shot);
    }
  });
});

for (const [shot, name, chosen, others] of [
  ["27-none-running", "今天没有在展期内的", ENDED, [SOON]],
  ["28-current-running", "当前展会就在展期内", A, [ENDED, TODAY]],
] as const)
  test(`离线打开，${name}：顶部条和原来一样`, async ({ page, context }) => {
    await openFromCopy(page, context, chosen, [...others]);
    await expect(current(page, chosen.name)).toBeVisible();
    await expect(page.getByText(/先记到这里/)).toHaveCount(0);
    await shoot(page, shot);
  });

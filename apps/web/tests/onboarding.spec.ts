import path from "node:path";
import { json, shoot } from "./support/shell-stub";
import { expect, guardedTest as test, type Page, type Route } from "./support/test";

/*
 * EA-21 上手引导的浏览器测试和截图（样稿 13，states.md §7）。
 * 必须用 playwright.onboarding.config.ts 运行；三个项目各自验证什么见那个文件的说明。
 * 加 SCREENSHOTS=1 时把 360×640、390×844 的截图写到 docs/ux/screenshots/ea-21-onboarding/。
 *
 * `/api/v1` 和 `/auth/v1` 是替身，IndexedDB 是浏览器真实的。这里用 tests/support/test.ts 的
 * `guardedTest`，不用那里的 `test`（那一份让页面以为“已经做过引导”，其它测试用）。数据都是虚构的。
 *
 * 麦克风：
 * - android-pixel：Chromium 的假麦克风（真的 getUserMedia、真的 AudioContext），里面放一段持续的音
 *   （不用 Chromium 默认的哔声，见配置文件）。不带 `mic` 的用例走这条路；
 * - chromium-short-sound：假麦克风里只有第 5.1 秒的一声 0.1 秒短音（只跑带 @short 的用例）；
 * - chromium-mic-denied：同一个 Chromium，不自动允许，getUserMedia 真的被拒绝（只跑带 @denied 的用例）；
 * - webkit-iphone：Playwright 的 WebKit 没有假麦克风，在 Windows 上连 mediaDevices、MediaStream、
 *   Web Audio 都没有。需要声音的用例（`needsAudio`）在这里跳过；其余的（什么时候出引导、标记、打不开的
 *   几种、没有 Web Audio 时“量不了音量”、首页提示卡）照常跑，麦克风是替身；
 * - 需要特定结局的用例显式传 `mic`：没有声音的流、以某个错误名失败、音频管线停在 suspended、没有 Web Audio。
 */

const NOW = new Date("2026-03-12T09:40:00Z");
const USER_ID = "7d1c0e4a-1111-4a2b-8c3d-000000000001";
const FAIR = "e1a0c0de-0000-4000-8000-00000000000a";
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-21-onboarding");
const SESSION_KEY = "ea-auth-session";
const MARKS = [
  `onboarding_done:${USER_ID}`,
  `tip_sender_closed:${USER_ID}`,
  `tip_invite_done:${USER_ID}`,
];

type Fair = Record<string, unknown> & { id: string };
/** 展会在 NOW 之后才开始：不在举办期间，首页提示卡可以出现。 */
const LATER: Fair = {
  id: FAIR,
  name: "法兰克福春季家居展",
  timezone: "Europe/Berlin",
  start_date: "2026-03-20",
  end_date: "2026-03-23",
  default_owner_name: null,
  can_edit: true,
};
/** NOW 落在展期内。 */
const RUNNING: Fair = { ...LATER, start_date: "2026-03-11", end_date: "2026-03-14" };

type Mic = "real" | "tone" | "silent" | "suspended" | "no-audio" | `error:${string}`;
type State = {
  role: "admin" | "member";
  exhibitions: Fair[];
  /** undefined：/profile 不带这一项。 */
  senderName?: string;
  invites: number;
  calls: string[];
  /** false：这个人从没打开过任何展会（服务器没有记“最近打开”的展会）。 */
  opened: boolean;
};

function backend(values: Partial<State> = {}): State {
  return {
    role: "member",
    exhibitions: [LATER],
    senderName: "",
    invites: 0,
    calls: [],
    opened: true,
    ...values,
  };
}

function fakeJwt(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400;
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: USER_ID, exp, role: "authenticated" })}.sig`;
}

async function answer(route: Route, state: State) {
  const request = route.request();
  const method = request.method();
  const p = new URL(request.url()).pathname.replace("/api/v1", "");
  state.calls.push(`${method} ${p}`);
  if (p === "/me")
    return json(route, {
      user_id: USER_ID,
      display_name: "王小雨",
      role: state.role,
      membership_epoch: "5e5e0000-0000-4000-8000-000000000001",
      team: {
        id: "7ea70000-0000-4000-8000-000000000001",
        name: "展位团队",
        company_name: "",
        can_edit: state.role === "admin",
      },
    });
  if (p === "/profile") {
    if (method === "PATCH") {
      const body = request.postDataJSON() as { sender_name?: string };
      if (typeof body.sender_name === "string") state.senderName = body.sender_name;
    }
    return json(route, {
      name: "王小雨",
      email_signature: "",
      last_exhibition_id: state.opened ? (state.exhibitions[0]?.id ?? null) : null,
      ...(state.senderName === undefined ? {} : { sender_name: state.senderName }),
    });
  }
  if (p === "/exhibitions" && method === "POST") {
    const row = { ...LATER, ...(request.postDataJSON() as Fair) };
    state.exhibitions = [row, ...state.exhibitions];
    return json(route, row, 201);
  }
  if (p === "/exhibitions") return json(route, { items: state.exhibitions, next_offset: null });
  const one = state.exhibitions.find((item) => p === `/exhibitions/${item.id}`);
  if (one) return json(route, one);
  if (p.endsWith("/summary"))
    return json(route, { recorded_today: 0, needs_action: 0, confirmed: 0 });
  if (p === "/me/pending") return json(route, { needs_action: 0 });
  if (p === "/team/members")
    return json(route, {
      can_manage: state.role === "admin",
      admin_count: 1,
      items: [
        {
          user_id: USER_ID,
          display_name: "王小雨",
          role: state.role,
          is_me: true,
          customer_count: 0,
          can_promote: false,
          can_demote: false,
          can_remove: false,
        },
      ],
    });
  if (p === "/team/invite" && method === "POST") {
    state.invites += 1;
    return json(route, { token: "t".repeat(43), expires_at: "2026-03-19T09:40:00Z" }, 201);
  }
  if (p === "/team/invite")
    return json(route, {
      active: state.invites > 0,
      expires_at: state.invites ? "2026-03-19T09:40:00Z" : null,
    });
  return json(route, { error: { code: "NOT_STUBBED", message: `${method} ${p}` } }, 500);
}

/** 登录会话、替身接口、麦克风和几个计数器（录音器、IndexedDB 写入、麦克风轨道）。 */
async function open(page: Page, state: State, mic?: Mic) {
  // 时间从 NOW 开始照常走（不固定）：试录的 10 秒按定时器数，需要时可以用 page.clock 快进。
  await page.clock.install({ time: NOW });
  const session = {
    access_token: fakeJwt(),
    refresh_token: "shell-refresh",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400,
    user: { id: USER_ID, aud: "authenticated", role: "authenticated", email: "lena@example.test" },
  };
  const mode: Mic = mic ?? "real";
  await page.addInitScript(
    ({ key, value, mode }) => {
      // “没有会话”的开关：模拟登录过期和退出之后的状态（标签页里的 sessionStorage 在重新加载后还在）。
      if (!sessionStorage.getItem("ob-no-session")) localStorage.setItem(key, value);

      const seen = { recorders: 0, idbWrites: 0, tracks: [] as MediaStreamTrack[] };
      if (mode === "no-audio") {
        // 没有 Web Audio 的浏览器（levelMeter 返回 null）。
        const globals = window as unknown as Record<string, unknown>;
        delete globals.AudioContext;
        delete globals.webkitAudioContext;
      }
      (window as unknown as { __ob: typeof seen }).__ob = seen;
      const Recorder = window.MediaRecorder;
      if (Recorder)
        window.MediaRecorder = new Proxy(Recorder, {
          construct(target, args: ConstructorParameters<typeof MediaRecorder>) {
            seen.recorders += 1;
            return new target(...args);
          },
        });
      for (const name of ["put", "add", "delete", "clear"] as const) {
        const original = IDBObjectStore.prototype[name] as (...args: unknown[]) => IDBRequest;
        (IDBObjectStore.prototype as unknown as Record<string, unknown>)[name] = function (
          this: IDBObjectStore,
          ...args: unknown[]
        ) {
          seen.idbWrites += 1;
          return original.apply(this, args);
        };
      }

      // Playwright 的 WebKit（Windows）没有 navigator.mediaDevices，也没有 MediaStream 和 Web Audio：
      // 补一个 mediaDevices，“麦克风”给一个只有轨道的假对象。这样的浏览器量不了音量。
      if (!navigator.mediaDevices)
        Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {} });
      const devices = navigator.mediaDevices;
      const real = devices.getUserMedia?.bind(devices);
      const bare = () => {
        const track = {
          readyState: "live",
          onended: null,
          stop() {
            this.readyState = "ended";
          },
        };
        return {
          getTracks: () => [track],
          getAudioTracks: () => [track],
        } as unknown as MediaStream;
      };
      const synthetic = async (tone: boolean) => {
        const context = new AudioContext();
        const out = context.createMediaStreamDestination();
        if (tone) {
          const source = context.createOscillator();
          source.connect(out);
          source.start();
        }
        await context.resume();
        return out.stream;
      };
      devices.getUserMedia = async (constraints) => {
        let stream: MediaStream;
        if (mode.startsWith("error:")) throw new DOMException("", mode.slice(6));
        if (typeof AudioContext === "undefined" || !real)
          stream = mode === "no-audio" || !real ? bare() : await real(constraints);
        else if (mode === "tone" || mode === "silent") stream = await synthetic(mode === "tone");
        else stream = await real(constraints);
        seen.tracks.push(...stream.getTracks());
        return stream;
      };
      if (mode === "suspended") {
        // iOS Safari 没有用户点按时的样子：resume() 之后仍然是 suspended。
        Object.defineProperty(AudioContext.prototype, "state", { get: () => "suspended" });
        AudioContext.prototype.resume = async () => undefined;
      }
    },
    { key: SESSION_KEY, value: JSON.stringify(session), mode },
  );
  await page.route("http://127.0.0.1:54399/auth/v1/**", (route) =>
    route.fulfill({ status: route.request().method() === "POST" ? 204 : 200, body: "" }),
  );
  await page.route("**/api/v1/**", (route) => answer(route, state));
}

type Seen = { recorders: number; idbWrites: number; tracks: MediaStreamTrack[] };
const seen = (page: Page) =>
  page.evaluate(() => {
    const value = (window as unknown as { __ob: Seen }).__ob;
    return {
      recorders: value.recorders,
      idbWrites: value.idbWrites,
      tracks: value.tracks.map((track) => track.readyState),
    };
  });

/** 手机上（IndexedDB meta 库）现在有哪些引导标记。 */
function marks(page: Page): Promise<string[]> {
  return page.evaluate(
    (keys) =>
      new Promise<string[]>((resolve, reject) => {
        const opening = indexedDB.open("ea-device");
        opening.onerror = () => reject(opening.error);
        opening.onsuccess = () => {
          const db = opening.result;
          const store = db.transaction("meta").objectStore("meta");
          const found: string[] = [];
          let left = keys.length;
          for (const key of keys) {
            const request = store.get(key);
            request.onsuccess = () => {
              if ((request.result as { value?: unknown } | undefined)?.value === true)
                found.push(key);
              if (--left === 0) {
                db.close();
                resolve(found);
              }
            };
          }
        };
      }),
    MARKS,
  );
}

/** 要真的量到音量的用例：Playwright 的 WebKit 没有 Web Audio，跳过（见文件头）。 */
function needsAudio(browserName: string) {
  test.skip(browserName === "webkit", "Playwright 的 WebKit 没有 Web Audio 和 MediaStream");
}

const trialTitle = (page: Page) => page.getByRole("heading", { level: 1, name: "试录 10 秒" });
const homeButton = (page: Page) => page.getByRole("button", { name: /说一位客户/ });
const result = (page: Page, title: string) => page.getByRole("heading", { level: 2, name: title });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const tips = (page: Page) => page.locator("[data-home-tip]");

/** 页面上从没出现过首页（引导出现之前不能先画首页再换掉）。 */
async function watchForHome(page: Page) {
  await page.addInitScript(() => {
    const flag = window as unknown as { __homeSeen: boolean };
    flag.__homeSeen = false;
    new MutationObserver(() => {
      if (document.body?.innerText.includes("说一位客户")) flag.__homeSeen = true;
    }).observe(document, { childList: true, subtree: true, characterData: true });
  });
}
const homeWasSeen = (page: Page) =>
  page.evaluate(() => (window as unknown as { __homeSeen: boolean }).__homeSeen);

test.describe("只有试录这一步（团队里已经有展会）", () => {
  test("加入已有展会团队的成员直接到试录：不建展会、不显示进度，首页没有先闪出来", async ({
    page,
  }) => {
    const state = backend();
    await open(page, state);
    await watchForHome(page);
    await page.goto("/record");
    await expect(trialTitle(page)).toBeVisible();
    await expect(page.getByRole("group", { name: /共 2 步/ })).toHaveCount(0);
    await expect(page.getByLabel("展会名称")).toHaveCount(0);
    await expect(page.getByRole("navigation")).toHaveCount(0);
    await expect(page.getByText("只检查麦克风，这段不会保存，也不会上传。")).toBeVisible();
    await expect(page.getByText("浏览器问能不能用麦克风时，请选“允许”。")).toBeVisible();
    expect(await homeWasSeen(page)).toBe(false);
    // 不点就不开麦克风。
    expect((await seen(page)).tracks).toEqual([]);
    await shoot(page, SHOT_DIR, "13-14-trial-only-before");
  });

  test("试录能用：不建录音器、不写手机、不发请求；结束后麦克风关掉；“开始记录客户”记下标记", async ({
    page,
    browserName,
  }) => {
    needsAudio(browserName);
    const state = backend();
    await open(page, state);
    await page.goto("/record");
    await expect(trialTitle(page)).toBeVisible();
    await page.waitForLoadState("networkidle");
    const before = await seen(page);
    const callsBefore = state.calls.length;
    const requests: string[] = [];
    const record = (request: { url(): string }) => requests.push(request.url());
    page.on("request", record);

    await button(page, "开始试录").click();
    await expect(button(page, "正在试录")).toHaveAttribute("aria-busy", "true");
    await expect(page.getByRole("status").locator(".sr-only")).toHaveText("正在试录");
    await expect(button(page, "先跳过")).toBeVisible();
    expect((await seen(page)).tracks).toEqual(["live"]);
    await expect(result(page, "麦克风能用，声音收到了。")).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByText("在展位上也这样说就行：公司和人、要什么、数量价格、下一步。"),
    ).toBeVisible();
    await expect(button(page, "先跳过")).toHaveCount(0);

    page.off("request", record);
    const after = await seen(page);
    expect(after.recorders).toBe(0);
    expect(after.idbWrites).toBe(before.idbWrites);
    expect(after.tracks).toEqual(["ended"]);
    // 没有请求离开页面。应用自己的静态文件不算（倒计时的数字字体第一次用到时才下载，同源的 /_next/static/）。
    expect(requests.filter((url) => !new URL(url).pathname.startsWith("/_next/static/"))).toEqual(
      [],
    );
    expect(state.calls.slice(callsBefore)).toEqual([]);
    expect(await marks(page)).toEqual([]);
    await shoot(page, SHOT_DIR, "13-03-ok-single-step");

    await button(page, "开始记录客户").click();
    await expect(homeButton(page)).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
    // 没有碰“看过数据去向说明”。
    expect(
      await page.evaluate(
        (key) =>
          new Promise((resolve) => {
            const opening = indexedDB.open("ea-device");
            opening.onsuccess = () => {
              const request = opening.result.transaction("meta").objectStore("meta").get(key);
              request.onsuccess = () => resolve(request.result ?? null);
            };
          }),
        `notice_seen:${USER_ID}`,
      ),
    ).toBeNull();

    // 同一台手机再打开：不再出现。
    await page.reload();
    await expect(homeButton(page)).toBeVisible();
    await expect(trialTitle(page)).toHaveCount(0);
  });

  test("开始前点“先跳过”：记下标记，到首页；登录过期后再登录也不再出现", async ({ page }) => {
    const state = backend();
    await open(page, state);
    await page.goto("/record");
    await button(page, "先跳过").click();
    await expect(homeButton(page)).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
    expect((await seen(page)).tracks).toEqual([]);

    // 登录过期（被动）：会话没了，手机上按账号存的东西不删。
    await page.evaluate((key) => {
      sessionStorage.setItem("ob-no-session", "1");
      localStorage.removeItem(key);
    }, SESSION_KEY);
    await page.goto("/record");
    await expect(page).toHaveURL(/\/login/);
    expect(await marks(page)).toEqual([MARKS[0]]);
    // 重新登录。
    await page.evaluate(() => sessionStorage.removeItem("ob-no-session"));
    await page.goto("/record");
    await expect(homeButton(page)).toBeVisible();
    await expect(trialTitle(page)).toHaveCount(0);
  });

  test("试录中点“先跳过”：马上停，麦克风关掉，到首页", async ({ page, browserName }) => {
    needsAudio(browserName);
    await open(page, backend());
    await page.goto("/record");
    await button(page, "开始试录").click();
    await expect(button(page, "正在试录")).toBeVisible();
    await shootListening(page, "13-07-listening");
    await button(page, "先跳过").click();
    await expect(homeButton(page)).toBeVisible();
    const after = await seen(page);
    expect(after.tracks).toEqual(["ended"]);
    expect(after.recorders).toBe(0);
    expect(await marks(page)).toEqual([MARKS[0]]);
  });

  test("没听到声音：10 秒结束才知道；“再试一次”直接重新开始；“先跳过，用打字记录”离开", async ({
    page,
    browserName,
  }) => {
    needsAudio(browserName);
    await open(page, backend(), "silent");
    await page.goto("/record");
    await button(page, "开始试录").click();
    await expect(button(page, "正在试录")).toBeVisible();
    await page.clock.runFor(9_000);
    await expect(button(page, "正在试录")).toBeVisible();
    await page.clock.runFor(1_500);
    await expect(result(page, "没听到声音")).toBeVisible();
    await expect(page.getByText("请靠近手机说话，或检查是否连着耳机。")).toBeVisible();
    expect((await seen(page)).tracks).toEqual(["ended"]);
    await shoot(page, SHOT_DIR, "13-04-silent");

    await button(page, "再试一次").click();
    // 不回“开始前”。
    await expect(button(page, "正在试录")).toBeVisible();
    await expect(button(page, "开始试录")).toHaveCount(0);
    await page.clock.runFor(10_500);
    await expect(result(page, "没听到声音")).toBeVisible();
    expect((await seen(page)).tracks).toEqual(["ended", "ended"]);

    await button(page, "先跳过，用打字记录").click();
    await expect(homeButton(page)).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
  });

  test("音频管线停在 suspended：显示“麦克风已经允许”（量不了音量），不是“没听到声音”", async ({
    page,
    browserName,
  }) => {
    needsAudio(browserName);
    await open(page, backend(), "suspended");
    await page.goto("/record");
    await button(page, "开始试录").click();
    // 允许后马上显示，不等 10 秒。
    await expect(result(page, "麦克风已经允许")).toBeVisible({ timeout: 5_000 });
    await expect(
      page.getByText("这台手机显示不了音量，没法检查声音。可以直接开始记录。"),
    ).toBeVisible();
    await expect(result(page, "没听到声音")).toHaveCount(0);
    await expect(button(page, "再试一次")).toHaveCount(0);
    await expect(button(page, "先跳过")).toHaveCount(0);
    const after = await seen(page);
    expect(after.tracks.every((state) => state === "ended")).toBe(true);
    await shoot(page, SHOT_DIR, "13-12-unmeasurable");
    await button(page, "开始记录客户").click();
    await expect(homeButton(page)).toBeVisible();
  });

  test("没有 Web Audio 的浏览器：麦克风给了也只说“麦克风已经允许”，麦克风马上关掉", async ({
    page,
  }) => {
    await open(page, backend(), "no-audio");
    await page.goto("/record");
    await button(page, "开始试录").click();
    await expect(result(page, "麦克风已经允许")).toBeVisible({ timeout: 5_000 });
    await expect(result(page, "没听到声音")).toHaveCount(0);
    const after = await seen(page);
    expect(after.tracks).toEqual(["ended"]);
    expect(after.recorders).toBe(0);
    await button(page, "开始记录客户").click();
    await expect(homeButton(page)).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
  });

  for (const [name, title, body, shot] of [
    [
      "NotAllowedError",
      "浏览器不让用麦克风",
      "可以先打字。要录音，请在浏览器的网站设置里允许使用麦克风，再点“再试一次”。",
      "13-08-denied",
    ],
    ["NotFoundError", "没有找到麦克风", "请连接设备后再试一次，也可以先打字。", "13-09-missing"],
    [
      "NotReadableError",
      "麦克风暂时用不了",
      "请关闭占用麦克风的应用后再试一次，也可以先打字。",
      "13-10-busy",
    ],
    ["AbortError", "没能开始录音", "请再试一次，也可以先打字。", "13-11-other"],
  ] as const)
    test(`打不开（${name}）：马上显示“${title}”`, async ({ page }) => {
      await open(page, backend(), `error:${name}`);
      await page.goto("/record");
      await button(page, "开始试录").click();
      await expect(result(page, title)).toBeVisible({ timeout: 5_000 });
      await expect(page.getByText(body)).toBeVisible();
      await expect(button(page, "再试一次")).toBeVisible();
      await expect(button(page, "先跳过，用打字记录")).toBeVisible();
      expect((await seen(page)).recorders).toBe(0);
      await shoot(page, SHOT_DIR, shot);
    });

  test("浏览器真的拒绝麦克风：马上显示“浏览器不让用麦克风”，可以跳过 @denied", async ({ page }) => {
    await open(page, backend(), "real");
    await page.goto("/record");
    await button(page, "开始试录").click();
    await expect(result(page, "浏览器不让用麦克风")).toBeVisible({ timeout: 5_000 });
    const after = await seen(page);
    expect(after.tracks).toEqual([]);
    expect(after.recorders).toBe(0);
    await button(page, "再试一次").click();
    await expect(result(page, "浏览器不让用麦克风")).toBeVisible({ timeout: 5_000 });
    await button(page, "先跳过，用打字记录").click();
    await expect(homeButton(page)).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
  });
});

/** 试录中的截图：把时间停在还剩 7 秒，截完再放开。 */
async function shootListening(page: Page, name: string) {
  if (process.env.SCREENSHOTS !== "1") return;
  await page.clock.runFor(3_000);
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 50));
  await shoot(page, SHOT_DIR, name);
  await page.clock.resume();
}

test.describe("两步（团队里还没有展会）", () => {
  test("第 1 步建展会后进第 2 步（2 / 2），不去首页；做完到首页", async ({ page }) => {
    const state = backend({ role: "admin", exhibitions: [] });
    await open(page, state, "silent");
    await watchForHome(page);
    await page.goto("/record");
    await expect(page.getByRole("heading", { level: 1, name: "先建你要去的展会" })).toBeVisible();
    await expect(page.getByRole("group", { name: "第 1 步，共 2 步" })).toHaveText("1 / 2");
    await expect(page.getByText("记下的客户都归到这个展会。之后可以再建。")).toBeVisible();
    await expect(page.getByRole("navigation")).toHaveCount(0);
    for (const label of ["展会名称", "开始日期", "结束日期", "展会时区", "默认负责人"])
      await expect(page.getByLabel(label)).toBeVisible();
    await shoot(page, SHOT_DIR, "13-01-create");

    // 校验照新建展会页：按钮不禁用，点了以后聚焦第一处错误。
    await button(page, "下一步：试录 10 秒").click();
    await expect(page.getByText("请填写展会名称")).toBeVisible();
    await expect(page.getByLabel("展会名称")).toBeFocused();
    await page.getByLabel("展会名称").fill("法兰克福春季家居展");
    await page.getByLabel("开始日期").fill("2026-03-23");
    await page.getByLabel("结束日期").fill("2026-03-20");
    await button(page, "下一步：试录 10 秒").click();
    await expect(page.getByText("结束日期不能早于开始日期")).toBeVisible();
    await shoot(page, SHOT_DIR, "13-02-create-error");
    expect(state.calls.filter((call) => call === "POST /exhibitions")).toEqual([]);

    await page.getByLabel("开始日期").fill("2026-03-20");
    await page.getByLabel("结束日期").fill("2026-03-23");
    await button(page, "下一步：试录 10 秒").click();
    await expect(trialTitle(page)).toBeVisible();
    await expect(trialTitle(page)).toBeFocused();
    await expect(page.getByRole("group", { name: "第 2 步，共 2 步" })).toHaveText("2 / 2");
    expect(state.calls.filter((call) => call === "POST /exhibitions")).toHaveLength(1);
    expect(await homeWasSeen(page)).toBe(false);
    // 建好展会还不算做过引导。
    expect(await marks(page)).toEqual([]);
    await shoot(page, SHOT_DIR, "13-06-before");

    await button(page, "先跳过").click();
    await expect(homeButton(page)).toBeVisible();
    await expect(page.getByRole("button", { name: /法兰克福春季家居展/ })).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
  });

  test("第 1 步刚建好的展会就是当前展会：试录结果照常写“开始记录客户”，点了就能记", async ({
    page,
  }) => {
    const state = backend({ role: "admin", exhibitions: [], opened: false });
    await open(page, state, "no-audio");
    await page.goto("/record");
    await page.getByLabel("展会名称").fill("法兰克福春季家居展");
    await button(page, "下一步：试录 10 秒").click();
    await expect(trialTitle(page)).toBeVisible();
    await button(page, "开始试录").click();
    await expect(result(page, "麦克风已经允许")).toBeVisible({ timeout: 5_000 });
    await expect(
      page.getByText("这台手机显示不了音量，没法检查声音。可以直接开始记录。"),
    ).toBeVisible();
    await expect(button(page, "完成")).toHaveCount(0);
    await button(page, "开始记录客户").click();
    await expect(homeButton(page)).toBeVisible();
  });

  test("做到一半关掉：下次再出现；已经建好展会就只出试录一步", async ({ page }) => {
    const state = backend({ role: "admin", exhibitions: [] });
    await open(page, state);
    await page.goto("/record");
    await page.getByLabel("展会名称").fill("法兰克福春季家居展");
    await button(page, "下一步：试录 10 秒").click();
    await expect(trialTitle(page)).toBeVisible();
    // 关掉再打开。
    await page.reload();
    await expect(trialTitle(page)).toBeVisible();
    await expect(page.getByRole("group", { name: /共 2 步/ })).toHaveCount(0);
    await expect(page.getByLabel("展会名称")).toHaveCount(0);
  });

  test("第 1 步“先跳过”：进第 2 步；仍然没有展会时按钮换说法，离开后是“先建一个展会”", async ({
    page,
    browserName,
  }) => {
    needsAudio(browserName);
    const state = backend({ role: "member", exhibitions: [] });
    await open(page, state);
    await page.goto("/record");
    await button(page, "先跳过").click();
    await expect(trialTitle(page)).toBeVisible();
    await expect(page.getByRole("group", { name: "第 2 步，共 2 步" })).toBeVisible();
    expect(state.calls.filter((call) => call === "POST /exhibitions")).toEqual([]);
    // 跳过第 1 步不算做过：这时关掉，下次还从第 1 步开始。
    expect(await marks(page)).toEqual([]);

    await button(page, "开始试录").click();
    await expect(result(page, "麦克风能用，声音收到了。")).toBeVisible({ timeout: 15_000 });
    await expect(button(page, "开始记录客户")).toHaveCount(0);
    await shoot(page, SHOT_DIR, "13-13-ok-no-exhibition");
    await button(page, "完成").click();
    await expect(page.getByRole("heading", { name: "先建一个展会" })).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
  });

  test("没有展会时，不能用的结果里文字按钮写“先跳过”", async ({ page }) => {
    await open(page, backend({ exhibitions: [] }), "error:NotFoundError");
    await page.goto("/record");
    await button(page, "先跳过").click();
    await button(page, "开始试录").click();
    await expect(result(page, "没有找到麦克风")).toBeVisible({ timeout: 5_000 });
    await expect(button(page, "先跳过，用打字记录")).toHaveCount(0);
    await button(page, "先跳过").click();
    await expect(page.getByRole("heading", { name: "先建一个展会" })).toBeVisible();
  });
});

test.describe("两次读数之间的短音（QA EA-QA-41 第 5 条）", () => {
  test("假麦克风里只有第 5.1 秒的一声 0.1 秒短音：也判成“能用” @short", async ({ page }) => {
    await open(page, backend(), "real");
    await page.goto("/record");
    // 连做三次：第一次是页面打开后的第一次试录，之后是“再试一次”，开始计时的时刻不同。
    await button(page, "开始试录").click();
    for (let round = 1; round <= 3; round += 1) {
      await expect(button(page, "正在试录")).toBeVisible();
      await expect(page.locator("[data-trial-result]"), `第 ${round} 次试录的结果`).toHaveAttribute(
        "data-trial-result",
        "ok",
        { timeout: 15_000 },
      );
      if (round < 3) await button(page, "再试一次").click();
    }
    const after = await seen(page);
    expect(after.tracks).toEqual(["ended", "ended", "ended"]);
    expect(after.recorders).toBe(0);
  });
});

test.describe("有展会但没有当前展会（被邀请的成员，展会还没开始，从没打开过展会）", () => {
  const invited = () => backend({ role: "member", exhibitions: [LATER], opened: false });

  test("试录能用：主按钮写“完成”，点了到“先选一个展会”，引导不替用户选", async ({
    page,
    browserName,
  }) => {
    needsAudio(browserName);
    const state = invited();
    await open(page, state);
    await page.goto("/record");
    await expect(trialTitle(page)).toBeVisible();
    await expect(page.getByRole("group", { name: /共 2 步/ })).toHaveCount(0);
    await button(page, "开始试录").click();
    await expect(result(page, "麦克风能用，声音收到了。")).toBeVisible({ timeout: 15_000 });
    await expect(
      page.getByText("在展位上也这样说就行：公司和人、要什么、数量价格、下一步。"),
    ).toBeVisible();
    await expect(button(page, "开始记录客户")).toHaveCount(0);
    await button(page, "完成").click();
    await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
    await expect(button(page, "选择展会")).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await marks(page)).toEqual([MARKS[0]]);
    // 没有替用户选展会：没有写“最近打开”的展会。
    expect(state.calls.filter((call) => call === "PATCH /profile")).toEqual([]);
  });

  test("量不了音量：主按钮写“完成”，正文只留第一句", async ({ page }) => {
    await open(page, invited(), "no-audio");
    await page.goto("/record");
    await button(page, "开始试录").click();
    await expect(result(page, "麦克风已经允许")).toBeVisible({ timeout: 5_000 });
    await expect(
      page.getByText("这台手机显示不了音量，没法检查声音。", { exact: true }),
    ).toBeVisible();
    await expect(button(page, "开始记录客户")).toHaveCount(0);
    await button(page, "完成").click();
    await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
  });

  test("不能用的结果：文字按钮写“先跳过”，点了到“先选一个展会”", async ({ page }) => {
    await open(page, invited(), "error:NotAllowedError");
    await page.goto("/record");
    await button(page, "开始试录").click();
    await expect(result(page, "浏览器不让用麦克风")).toBeVisible({ timeout: 5_000 });
    await expect(button(page, "先跳过，用打字记录")).toHaveCount(0);
    await button(page, "先跳过").click();
    await expect(page.getByRole("heading", { name: "先选一个展会" })).toBeVisible();
    expect(await marks(page)).toEqual([MARKS[0]]);
  });
});

test.describe("主动退出", () => {
  test("退出登录删掉三个标记；再登录只出现试录那一步，可以跳过", async ({ page }) => {
    const state = backend({ role: "admin" });
    await open(page, state);
    await page.goto("/record");
    await button(page, "先跳过").click();
    await expect(tips(page)).toHaveCount(2);
    await page.getByRole("button", { name: "关闭“填写发件人资料”提示" }).click();
    await page.getByRole("button", { name: "关闭“邀请同事一起记”提示" }).click();
    await expect(tips(page)).toHaveCount(0);
    await expect.poll(() => marks(page)).toEqual(MARKS);

    await page.goto("/me");
    await page.evaluate(() => sessionStorage.setItem("ob-no-session", "1"));
    await page.getByRole("button", { name: "退出登录" }).click();
    await expect(page).toHaveURL(/\/login$/);
    expect(await marks(page)).toEqual([]);

    await page.evaluate(() => sessionStorage.removeItem("ob-no-session"));
    await page.goto("/record");
    await expect(trialTitle(page)).toBeVisible();
    await expect(page.getByRole("group", { name: /共 2 步/ })).toHaveCount(0);
    await button(page, "先跳过").click();
    await expect(homeButton(page)).toBeVisible();
    // 卡片也可以再出现一次。
    await expect(tips(page)).toHaveCount(2);
  });
});

test.describe("首页提示卡", () => {
  /** 做过引导的人打开首页。 */
  async function home(page: Page, state: State) {
    await open(page, state);
    await page.goto("/record");
    await button(page, "先跳过").click();
    await expect(homeButton(page)).toBeVisible();
  }
  const entryTops = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll("main button")]
        .filter((item) => /说一位客户|打字记录/.test(item.textContent ?? ""))
        .map((item) => Math.round(item.getBoundingClientRect().top + window.scrollY)),
    );

  test("管理员：两张，“填写发件人资料”在上；关掉一张不影响另一张，上面的按钮不移位", async ({
    page,
  }) => {
    const state = backend({ role: "admin" });
    await home(page, state);
    await expect(tips(page)).toHaveCount(2);
    await expect(tips(page).nth(0)).toContainText("填写发件人资料 ›");
    await expect(tips(page).nth(0)).toContainText("英文姓名还没填，邮件落款要用。");
    await expect(tips(page).nth(1)).toContainText("邀请同事一起记 ›");
    await expect(tips(page).nth(1)).toContainText("同事的客户会汇总到同一张 Excel。");
    await expect(tips(page).nth(0).getByRole("link")).toHaveAttribute("href", "/me/sender");
    await expect(tips(page).nth(1).getByRole("link")).toHaveAttribute("href", "/team");
    // 卡片在两个入口下面、“刚刚记的”上面。
    const order = await page.evaluate(() => {
      const top = (node: Element | null) => node?.getBoundingClientRect().top ?? -1;
      const entries = [...document.querySelectorAll("main button")].find((item) =>
        item.textContent?.includes("打字记录"),
      );
      return [
        top(entries ?? null),
        top(document.querySelector("[data-home-tip]")),
        top(document.querySelector("#recent-title")),
      ];
    });
    expect(order[0]).toBeLessThan(order[1]);
    expect(order[1]).toBeLessThan(order[2]);
    // ✕ 的可点区域 48×48，和文字链接不重叠。
    for (const tip of await tips(page).all()) {
      const close = await tip.getByRole("button").boundingBox();
      const link = await tip.getByRole("link").boundingBox();
      expect(close!.width).toBeGreaterThanOrEqual(48);
      expect(close!.height).toBeGreaterThanOrEqual(48);
      expect(link!.x + link!.width).toBeLessThanOrEqual(close!.x + 0.5);
    }
    await shoot(page, SHOT_DIR, "13-05-home-admin");

    const before = await entryTops(page);
    await page.getByRole("button", { name: "关闭“填写发件人资料”提示" }).click();
    await expect(tips(page)).toHaveCount(1);
    await expect(tips(page).getByRole("link")).toBeFocused();
    expect(await entryTops(page)).toEqual(before);
    await page.getByRole("button", { name: "关闭“邀请同事一起记”提示" }).click();
    await expect(tips(page)).toHaveCount(0);
    await expect(page.locator("#recent-title")).toBeFocused();
    expect(await entryTops(page)).toEqual(before);

    await page.reload();
    await expect(homeButton(page)).toBeVisible();
    await expect(page.locator("#recent-title")).toBeVisible();
    await expect(tips(page)).toHaveCount(0);
  });

  test("成员：只有“填写发件人资料”", async ({ page }) => {
    await home(page, backend({ role: "member" }));
    await expect(tips(page)).toHaveCount(1);
    await expect(tips(page)).toContainText("填写发件人资料");
    await shoot(page, SHOT_DIR, "13-15-home-member");
  });

  test("展会举办期间两张都不显示", async ({ page }) => {
    await home(page, backend({ role: "admin", exhibitions: [RUNNING] }));
    await expect(page.locator("#recent-title")).toBeVisible();
    await expect(tips(page)).toHaveCount(0);
  });

  test("英文姓名保存后卡片自动消失，不用重新打开应用", async ({ page }) => {
    const state = backend({ role: "member" });
    await home(page, state);
    await tips(page).getByRole("link").click();
    await expect(page).toHaveURL(/\/me\/sender$/);
    await page.getByLabel("英文姓名").fill("Amy Wang");
    await button(page, "保存").click();
    await expect(page.getByText("已保存")).toBeVisible();
    await page.getByRole("link", { name: "返回我的" }).click();
    await page.getByRole("link", { name: "记录" }).click();
    await expect(homeButton(page)).toBeVisible();
    await expect(page.locator("#recent-title")).toBeVisible();
    await expect(tips(page)).toHaveCount(0);
    // 不是手动关掉的：没有记“已关闭”。
    expect(await marks(page)).toEqual([MARKS[0]]);
  });

  test("英文姓名已经填了：管理员只有“邀请同事一起记”；在这台手机上生成邀请链接后不再出现", async ({
    page,
  }) => {
    const state = backend({ role: "admin", senderName: "Amy Wang" });
    await home(page, state);
    await expect(tips(page)).toHaveCount(1);
    await expect(tips(page)).toContainText("邀请同事一起记");
    // 首页不为这张卡片读成员列表和邀请状态。
    expect(state.calls.filter((call) => call.includes("/team/"))).toEqual([]);

    await tips(page).getByRole("link").click();
    await expect(page).toHaveURL(/\/team$/);
    await button(page, "邀请同事加入").click();
    await button(page, "生成邀请链接").click();
    await expect.poll(() => state.invites).toBe(1);
    await expect.poll(() => marks(page)).toEqual([MARKS[0], MARKS[2]]);

    await page.goto("/record");
    await expect(homeButton(page)).toBeVisible();
    await expect(page.locator("#recent-title")).toBeVisible();
    await expect(tips(page)).toHaveCount(0);
  });

  test("发件人资料没读到英文姓名这一项：不显示这张，也不出错", async ({ page }) => {
    await home(page, backend({ role: "member", senderName: undefined }));
    await expect(page.locator("#recent-title")).toBeVisible();
    await expect(tips(page)).toHaveCount(0);
    await expect(page.getByRole("main").getByRole("alert")).toHaveCount(0);
  });
});

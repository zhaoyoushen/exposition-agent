import { expect, test, type Page, type Route } from "./support/test";
import path from "node:path";

/*
 * EA-08 手机本地队列 + EA-07 待处理 + EA-17 记录首页的浏览器测试和截图。
 * 必须用 playwright.ea08.config.ts 运行（两个手机项目：webkit-iphone、android-pixel）：
 *   npx playwright test -c playwright.ea08.config.ts --project=android-pixel
 * 加 SHELL_SCREENSHOTS=1 时把 360×640、390×844 的截图写到 docs/ux/screenshots/ea-08-review/。
 *
 * `/api/v1` 和 `/auth/v1` 是替身（只验证页面和手机队列的行为，真实链路见后端 tests/test_ea07_pending.py）；
 * IndexedDB 是浏览器真实的。数据都是虚构的。
 */

const NOW = new Date("2026-03-12T09:00:00Z");
const USER_ID = "7d1c0e4a-1111-4a2b-8c3d-000000000001";
const FAIR = "e1a0c0de-0000-4000-8000-00000000000a";
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
const EPOCH = "e0000000-0000-4000-8000-000000000001";
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-08-review");
const VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
];

type Backend = {
  epoch: string;
  teamId: string;
  online: boolean;
  submits: { body: Record<string, unknown>; epoch: string | null; user: string | null }[];
  /** 设了就等它完成再回答 /me（两个标签页的测试：回答到达前另一个标签页换了账号）。 */
  holdMe: Promise<void> | null;
  meRequests: number;
  /** 展会列表（被移除后得到的个人团队里一个展会都没有：空列表）。 */
  noExhibitions: boolean;
  reviews: Record<string, unknown>[];
  pending: Record<string, unknown>;
  leads: Record<string, unknown>[];
  submitStatus: number;
  /** 文字整理发给哪家服务商（`/me` 的 `data_flow.extraction.name`）；中途改掉就是服务器换了服务商。 */
  extractionName: string;
};

function backend(values: Partial<Backend> = {}): Backend {
  return {
    epoch: EPOCH,
    teamId: "7ea70000-0000-4000-8000-000000000001",
    online: true,
    submits: [],
    reviews: [],
    pending: {
      retry: [],
      review: [],
      confirm: [],
      processing: [],
      notes_count: 0,
      needs_action: 0,
      exhibition_timezone: "Europe/Berlin",
    },
    leads: [],
    submitStatus: 201,
    holdMe: null,
    meRequests: 0,
    noExhibitions: false,
    extractionName: "OpenRouter",
    ...values,
  };
}

function fakeJwt(sub: string = USER_ID): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400;
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub, exp, role: "authenticated" })}.sig`;
}

/** 浏览器里 Supabase 存的登录会话（虚构账号）。 */
function sessionFor(sub: string, email: string) {
  return {
    access_token: fakeJwt(sub),
    refresh_token: `ea08-refresh-${sub.slice(-4)}`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400,
    user: { id: sub, aud: "authenticated", role: "authenticated", email },
  };
}

/** 请求用的是谁的令牌（替身按它回答，像服务器一样）。 */
function tokenUser(authorization: string | undefined): string | null {
  const token = authorization?.split(" ")[1];
  if (!token) return null;
  try {
    return (JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString()) as { sub: string })
      .sub;
  } catch {
    return null;
  }
}

const OTHER_USER = "7d1c0e4a-1111-4a2b-8c3d-0000000000b2";

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

const fair = {
  id: FAIR,
  name: "法兰克福春季家居展",
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: "2026-03-14",
  default_owner_name: null,
  team_id: "7ea70000-0000-4000-8000-000000000001",
  created_by: USER_ID,
  created_at: "2026-02-01T08:00:00Z",
  updated_at: "2026-02-01T08:00:00Z",
  can_edit: true,
};

async function stub(page: Page, state: Backend) {
  await page.clock.setFixedTime(NOW);
  const session = sessionFor(USER_ID, "lena@example.test");
  // 只在第一次打开时写入登录会话：退出登录后再打开页面不会被重新登录。
  await page.addInitScript((value) => {
    if (!sessionStorage.getItem("ea08-seeded")) {
      localStorage.setItem("ea-auth-session", value);
      sessionStorage.setItem("ea08-seeded", "1");
    }
  }, JSON.stringify(session));
  await page.route("http://127.0.0.1:54399/auth/v1/**", async (route) => {
    // 替身路由在浏览器离线时也会回答；真的离线时这个请求根本发不出去。退出要靠“有没有回应”判断离线，
    // 所以离线时让它像真的断网一样失败。
    const online = await page.evaluate(() => navigator.onLine).catch(() => true);
    if (!online) return route.abort("internetdisconnected");
    return route.fulfill({ status: route.request().method() === "POST" ? 204 : 200, body: "" });
  });
  await page.route("**/api/v1/**", async (route) => {
    if (!state.online) return route.abort("internetdisconnected");
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname.replace("/api/v1", "");
    const method = request.method();
    const user = tokenUser(request.headers()["authorization"]);
    if (p === "/me") {
      state.meRequests += 1;
      if (state.holdMe) await state.holdMe;
    }
    if (p === "/me" && user === OTHER_USER)
      return json(route, {
        user_id: OTHER_USER,
        display_name: "赵敏",
        role: "admin",
        membership_epoch: "e0000000-0000-4000-8000-0000000000b2",
        team: {
          id: "7ea70000-0000-4000-8000-0000000000b2",
          name: "赵敏的团队",
          company_name: "",
          company_background: "",
          product_glossary: "",
          updated_at: "2026-02-01T08:00:00Z",
          can_edit: true,
        },
      });
    if (p === "/me")
      return json(route, {
        user_id: USER_ID,
        display_name: "王小雨",
        role: "admin",
        membership_epoch: state.epoch,
        team: {
          id: state.teamId,
          name: "Nordwind 外贸",
          company_name: "",
          company_background: "",
          product_glossary: "",
          updated_at: "2026-02-01T08:00:00Z",
          can_edit: true,
        },
        data_flow: {
          transcription: { recipient: "own_server", name: "", outside_mainland_china: false },
          extraction: {
            recipient: "third_party",
            name: state.extractionName,
            outside_mainland_china: true,
          },
        },
      });
    if (p === "/profile")
      return json(route, { last_exhibition_id: state.noExhibitions ? null : FAIR });
    if (p === "/exhibitions")
      return json(route, { items: state.noExhibitions ? [] : [fair], next_offset: null });
    if (p === `/exhibitions/${FAIR}`) return json(route, fair);
    if (p === `/exhibitions/${FAIR}/summary`)
      return json(route, {
        recorded_today: 14,
        needs_action: state.pending.needs_action,
        confirmed: 9,
        exhibition_timezone: "Europe/Berlin",
      });
    if (p === "/me/pending") return json(route, state.pending);
    if (p === `/exhibitions/${FAIR}/conversation`) return json(route, { id: NOTES, messages: [] });
    if (p === `/exhibitions/${FAIR}/notes`)
      return json(route, { items: [], exhibition_timezone: "Europe/Berlin" });
    if (p === `/exhibitions/${FAIR}/leads`)
      return json(route, {
        items: state.leads,
        next_offset: null,
        exhibition_timezone: "Europe/Berlin",
      });
    if (p === `/conversations/${NOTES}/messages` && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      const epoch = request.headers()["x-membership-epoch"] ?? null;
      state.submits.push({ body, epoch, user });
      // 和服务器一样：别的账号的令牌带着这个团队的 epoch → 409。
      if (user !== USER_ID)
        return json(
          route,
          { error: { code: "MEMBERSHIP_EPOCH_MISMATCH", message: "x", retryable: false } },
          409,
        );
      if (state.submitStatus !== 201)
        return json(
          route,
          {
            error: {
              code: state.submitStatus === 409 ? "MEMBERSHIP_EPOCH_MISMATCH" : "X",
              message: "x",
              retryable: false,
            },
          },
          state.submitStatus,
        );
      return json(route, { id: "m1", ...body }, 201);
    }
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    if (p === "/me/pending/review") {
      state.reviews.push(request.postDataJSON() as Record<string, unknown>);
      return json(route, { records: [] }, 202);
    }
    return json(route, { error: { code: "NOT_STUBBED", message: p } }, 500);
  });
}

async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  const project = test.info().project.name;
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(150);
    await page.screenshot({
      path: path.join(SHOT_DIR, `${name}-${viewport.width}x${viewport.height}-${project}.png`),
    });
  }
}

async function typeRecord(page: Page, text: string) {
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill(text);
  await page.getByRole("button", { name: "存下来" }).click();
}

test("打字记录离线存进手机，联网后带存下时的 epoch 和首次保存时间上传", async ({ page }) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /拍名片/ })).toHaveCount(0); // data_flow 里没有 card：没配置名片识别
  await shoot(page, "01-record-home");

  state.online = false;
  await page.context().setOffline(true);
  await typeRecord(page, "  Casa Brisa 的 Marco，要竹制砧板  ");
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();
  await shoot(page, "02-saved-offline");

  // 刷新页面也不丢（IndexedDB）。没有 Service Worker，断网时整页刷新打不开（技术提案 §12.2 A12），
  // 所以这里在“连得上页面、连不上服务器”的情况下刷新。
  await page.context().setOffline(false);
  await page.reload();
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();
  expect(state.submits).toHaveLength(0);

  state.online = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => state.submits.length).toBe(1);
  const sent = state.submits[0];
  expect(sent.epoch).toBe(EPOCH);
  expect(sent.body.content).toBe("  Casa Brisa 的 Marco，要竹制砧板  "); // 不去首尾空白
  expect(sent.body.capture_kind).toBe("text");
  expect(sent.body.client_captured_at).toBe(NOW.toISOString());
  await expect(page.getByText("还在手机上 1 条")).toHaveCount(0);
});

test("打字超过 12000 字：计数变红、存下来禁用", async ({ page }) => {
  await stub(page, backend());
  await page.goto("/record");
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill("😀".repeat(12001));
  await expect(page.getByText("超出上限 1 字，请删减。")).toBeVisible();
  await expect(page.getByRole("button", { name: "存下来" })).toBeDisabled();
});

test("被移除成员：epoch 变了，不发上传请求，显示“无法上传”横幅和胶囊", async ({ page }) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await page.context().setOffline(true);
  await typeRecord(page, "离开团队前记下的");
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();
  state.epoch = "e0000000-0000-4000-8000-0000000000ff";
  state.teamId = "7ea70000-0000-4000-8000-0000000000ff";
  state.online = true;
  await page.context().setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("main").getByText("有 1 条内容无法上传")).toBeVisible();
  await expect(page.getByRole("button", { name: /1 条无法上传/ })).toBeVisible();
  expect(state.submits).toHaveLength(0);
  await shoot(page, "03-removed-member");
});

test("退出登录时有没上传的内容：先提示，放弃这 N 条并退出（二次确认）", async ({ page }) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await page.context().setOffline(true);
  await typeRecord(page, "没传上去的一条");
  // 切换标签页要从服务器取页面（没有 Service Worker）：先连上网络换到“我的”，再断网点退出。
  await page.context().setOffline(false);
  await page.getByRole("link", { name: "我的" }).click();
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await page.context().setOffline(true);
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("dialog", { name: "这台手机上还有 1 条没上传的内容" })).toBeVisible();
  await expect(page.getByText("现在没有网络，连上后会自动上传。")).toBeVisible();
  await shoot(page, "04-logout-choose");
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
  await expect(page.getByRole("dialog", { name: "放弃这 1 条内容并退出？" })).toBeVisible();
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
  // 断网也能退出（ea08c 第 5 点）：本机登录状态已经清掉；登录页打不开（没有 Service Worker），
  // 原地显示“已退出登录”（PO 验收 8）；连上网络后自动转到登录页，再打开应用也回到登录页。
  await expect(page.getByRole("heading", { name: "已退出登录" })).toBeVisible();
  await page.context().setOffline(false);
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "已退出登录" })).toHaveCount(0);
  await page.goto("/record");
  await expect(page).toHaveURL(/\/login/);
});

test("核对文字：改文字、选新客户、开始整理是一个请求，带 request_id", async ({ page }) => {
  const state = backend({
    pending: {
      retry: [],
      review: [
        {
          id: "a0000000-0000-4000-8000-000000000001",
          content: "西班牙瓦伦西亚 卡萨布里萨，联系人马可",
          original_content: "西班牙瓦伦西亚 卡萨布里萨，联系人马可",
          capture_kind: "voice",
          captured_at: "2026-03-12T08:58:00Z",
          created_by: "9d1c0e4a-2222-4a2b-8c3d-000000000009",
          created_by_name: "李强",
          is_mine: false,
          resolution: "needs_selection",
        },
      ],
      confirm: [],
      processing: [],
      notes_count: 2,
      needs_action: 1,
      exhibition_timezone: "Europe/Berlin",
    },
  });
  await stub(page, state);
  await page.goto("/inbox");
  await expect(page.getByText("李强 录入")).toBeVisible(); // 转交来的项（PO D4）
  await expect(page.getByRole("link", { name: /展会笔记（2）/ })).toBeVisible();
  await shoot(page, "05-inbox");
  await page.getByRole("link", { name: /西班牙瓦伦西亚/ }).click();
  await page.getByLabel("记录文字").fill("西班牙瓦伦西亚 Casa Brisa，联系人 Marco");
  await page.getByRole("button", { name: "看修改前的文字" }).click();
  await expect(page.getByText("修改前")).toBeVisible();
  await shoot(page, "06-review-edited");
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  await expect.poll(() => state.reviews.length).toBe(1);
  const body = state.reviews[0];
  expect(body.target).toBe("new");
  expect(typeof body.request_id).toBe("string");
  expect(body.records).toEqual([
    {
      message_id: "a0000000-0000-4000-8000-000000000001",
      content: "西班牙瓦伦西亚 Casa Brisa，联系人 Marco",
    },
  ]);
});

test("同步面板：被明确拒绝的标“无法上传”，有原因和“放弃这条”（二次确认）", async ({ page }) => {
  const state = backend({ submitStatus: 422 });
  await stub(page, state);
  await page.goto("/record");
  await typeRecord(page, "展会已经被删除的那一条");
  await expect.poll(() => state.submits.length).toBe(1);
  await page.getByRole("button", { name: /1 条无法上传/ }).click();
  const panel = page.getByRole("dialog", { name: "还有 1 条在这台手机上" });
  await expect(panel.getByText("无法上传")).toBeVisible();
  await shoot(page, "07-sync-panel-rejected");
  await panel.getByRole("button", { name: /放弃这条：未命名客户 · 文字/ }).click();
  await expect(page.getByRole("dialog", { name: "放弃这条内容？" })).toBeVisible();
  await shoot(page, "08-discard-one-confirm");
  await page.getByRole("button", { name: "放弃这条", exact: true }).click();
  await expect(page.getByText("已放弃 1 条内容")).toBeVisible();
});

test("服务器回 429：胶囊仍是“1 条未上传”，标签仍是“在手机上”；“立即同步”又遇到 429 也一样，放行后传上去", async ({
  page,
}) => {
  const state = backend({ submitStatus: 429 });
  await stub(page, state);
  await page.goto("/record");
  await typeRecord(page, "传得太快的那一条");
  await expect.poll(() => state.submits.length).toBe(1);
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  const panel = page.getByRole("dialog", { name: "还有 1 条在这台手机上" });
  await expect(panel.getByText("在手机上", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "立即同步" }).click();
  await expect.poll(() => state.submits.length).toBeGreaterThan(1);
  await expect(panel.getByText("在手机上", { exact: true })).toBeVisible();
  await expect(panel.getByText(/上传失败|无法上传/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: /条无法上传/ })).toHaveCount(0);
  state.submitStatus = 201;
  await panel.getByRole("button", { name: "立即同步" }).click();
  await expect(panel).toBeHidden();
});

test("第一次录音前：数据去向说明（按配置选写法），“先不录”不录音", async ({ page }) => {
  await stub(page, backend());
  await page.goto("/record");
  await page.getByRole("button", { name: /说一位客户/ }).click();
  const notice = page.getByRole("dialog", { name: "记下的内容会去哪里" });
  await expect(notice).toBeVisible();
  await expect(notice.getByText(/文字会发给 OpenRouter 的 AI 模型/)).toBeVisible();
  await expect(
    notice.getByText("请只录你自己总结的客户要点，不要录下和客户的对话。"),
  ).toBeVisible();
  await expect(notice.getByRole("button", { name: "关闭" })).toHaveCount(0);
  await shoot(page, "09-data-use-notice");
  await notice.getByRole("button", { name: "先不录" }).click();
  await expect(page.getByRole("dialog", { name: "正在录音" })).toHaveCount(0);
});

test("同步时读到服务商换了：正在录的这段照常录完，下一次录音前再出一次说明", async ({
  page,
}, testInfo) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  // 手机上先有一条没上传的：同步引擎只在有内容要传时才读 /me。
  state.online = false;
  await typeRecord(page, "汉堡的 Nordlicht 要硅胶收纳盒样品");
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();

  const notice = page.getByRole("dialog", { name: "记下的内容会去哪里" });
  const recording = page.getByRole("dialog", { name: "正在录音" });
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(notice.getByText(/文字会发给 OpenRouter 的 AI 模型/)).toBeVisible();
  await notice.getByRole("button", { name: "知道了，开始录音" }).click();
  await expect(recording).toBeVisible();

  // 录音途中恢复联网，服务器这时已经换了服务商：同步读 /me、把那条文字传上去。页面没有切到后台过。
  state.extractionName = "Acme";
  state.online = true;
  const meBefore = state.meRequests;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => state.submits.length).toBe(1);
  expect(state.meRequests).toBeGreaterThan(meBefore);
  // 正在录的这段按开始时看过的说明走：不打断、不弹说明。
  // 录够一会儿再停：刚开始就停的录音可能一个字节都没有，那是另一回事，不归这一条管。
  if (testInfo.project.name === "android-pixel")
    await expect.poll(async () => (await localCounts(page)).chunks).toBeGreaterThan(1);
  else await page.waitForTimeout(1500);
  await expect(recording).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect(recording).toHaveCount(0);

  // 下一次录音前：新的说明，确认后才录。
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(notice.getByText(/文字会发给 Acme 的 AI 模型/)).toBeVisible();
  await expect(recording).toHaveCount(0);
  await notice.getByRole("button", { name: "知道了，开始录音" }).click();
  await expect(recording).toBeVisible();
  await page.getByRole("button", { name: "放弃这段录音" }).click();
  await page
    .getByRole("dialog", { name: "放弃这段录音？" })
    .getByRole("button", { name: "放弃这段录音" })
    .click();
  await expect(recording).toHaveCount(0);

  // 看过新的了：不再出。离线重新打开，用的也是新的配置（手机上存的那份跟着更新了）。
  state.online = false;
  await page.reload();
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await expect(recording).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test("核对文字：补充给已有客户，选择客户面板按公司名和联系人搜索", async ({ page }) => {
  const state = backend({
    pending: {
      retry: [],
      review: [
        {
          id: "a0000000-0000-4000-8000-000000000002",
          content: "汉堡的 Nordlicht，联系人 Lena，要硅胶收纳盒",
          original_content: "汉堡的 Nordlicht，联系人 Lena，要硅胶收纳盒",
          capture_kind: "voice",
          captured_at: "2026-03-12T08:14:00Z",
          created_by: USER_ID,
          created_by_name: "王小雨",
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
    leads: [
      {
        id: "1ead0000-0000-4000-8000-000000000001",
        exhibition_id: FAIR,
        conversation_id: "c1",
        version: 1,
        confirmed_data: {
          company: "Nordlicht GmbH",
          contact_name: "Lena Vogt",
          country: "Germany",
          product: "硅胶收纳盒",
        },
        draft_data: null,
      },
    ],
  });
  await stub(page, state);
  await page.goto("/inbox/review/a0000000-0000-4000-8000-000000000002");
  await page.getByText("补充给已有客户…").click();
  const sheet = page.getByRole("dialog", { name: "选择客户" });
  await expect(sheet.getByText("Lena Vogt · Nordlicht GmbH")).toBeVisible();
  await shoot(page, "10-select-customer");
  await sheet.getByText("Lena Vogt · Nordlicht GmbH").click();
  await expect(page.getByText("补充给 Lena Vogt")).toBeVisible();
  await expect(page.getByRole("button", { name: "换一位" })).toBeVisible();
  await shoot(page, "11-customer-chosen");
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  await expect.poll(() => state.reviews.length).toBe(1);
  expect(state.reviews[0]).toMatchObject({
    target: "existing",
    lead_id: "1ead0000-0000-4000-8000-000000000001",
  });
});

// ---- Designer PR #49 复核的修改（第 1–5 处和三处小改） ----

/** 让写进 IndexedDB 的 items、chunks 抛 QuotaExceededError（模拟手机存储满），`set(false)` 恢复。 */
async function installWriteFailure(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __ea08FailWrites?: boolean };
    w.__ea08FailWrites = false;
    for (const name of ["add", "put"] as const) {
      const original = IDBObjectStore.prototype[name];
      IDBObjectStore.prototype[name] = function (this: IDBObjectStore, ...args: unknown[]) {
        if (w.__ea08FailWrites && (this.name === "items" || this.name === "chunks"))
          throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        return (original as (...a: unknown[]) => IDBRequest).apply(this, args);
      } as typeof original;
    }
  });
  return (fail: boolean) =>
    page.evaluate((value) => {
      (window as unknown as { __ea08FailWrites?: boolean }).__ea08FailWrites = value;
    }, fail);
}

/** 本机库里的内容条数和录音块数（直接读浏览器的 IndexedDB）。 */
function localCounts(page: Page) {
  return page.evaluate(
    () =>
      new Promise<{ items: number; chunks: number; states: string[] }>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(["items", "chunks"], "readonly");
          const items = tx.objectStore("items").getAll();
          const chunks = tx.objectStore("chunks").count();
          tx.oncomplete = () => {
            resolve({
              items: items.result.length,
              chunks: chunks.result,
              states: items.result.map((item: { state: string }) => item.state),
            });
            db.close();
          };
        };
      }),
  );
}

/** 开始录音（第一次会弹数据去向说明），录一会儿之后让写入失败，点“说完了”，出现失败面板。 */
async function recordUntilWriteFails(page: Page, setFail: (fail: boolean) => Promise<void>) {
  await page.getByRole("button", { name: /说一位客户/ }).click();
  await page.getByRole("button", { name: "知道了，开始录音" }).click();
  await expect(page.getByRole("dialog", { name: "正在录音" })).toBeVisible();
  // 先正常写进去两三块，再让存储“满了”：中途失败，失败前和失败后录的都要在。
  await expect.poll(async () => (await localCounts(page)).chunks).toBeGreaterThan(1);
  await setFail(true);
  await page.waitForTimeout(1500);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect(page.getByRole("alertdialog", { name: "这段录音没存进手机" })).toBeVisible();
}

test("边录边写中途写入失败：录音留在内存里，存储恢复后“再存一次”存下整段", async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "边录边写只在 Chromium 上");
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const setFail = await installWriteFailure(page);
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false; // 存下的内容留在手机上，不上传
  await recordUntilWriteFails(page, setFail);
  await shoot(page, "12-write-failed");
  await setFail(false);
  await page.getByRole("button", { name: "再存一次" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();
  // 一条完整的录音（整段一块），半截草稿在同一事务里去掉了。
  const counts = await localCounts(page);
  expect(counts).toEqual({ items: 1, chunks: 1, states: ["saved"] });
  expect(errors.filter((message) => /Quota/.test(message))).toEqual([]);
});

test("写入失败面板“改为打字记下要点”打开打字屏，打的字存下", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "边录边写只在 Chromium 上");
  const setFail = await installWriteFailure(page);
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false; // 存下的内容留在手机上，不上传
  await recordUntilWriteFails(page, setFail);
  await setFail(false);
  await page.getByRole("button", { name: "改为打字记下要点" }).click();
  const typing = page.getByRole("dialog", { name: "打字记录" });
  await expect(typing).toBeVisible();
  await expect(typing.getByLabel("记录内容")).toBeFocused();
  await shoot(page, "13-switched-to-typing");
  await typing.getByLabel("记录内容").fill("录音没存上，打字补：Nordlicht 的 Lena 要样品");
  await typing.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  // 只剩打的这一条：没存成的半截录音删掉了，不会下次打开时当成“被打断的录音”。
  const counts = await localCounts(page);
  expect(counts.items).toBe(1);
  expect(counts.states).toEqual(["saved"]);
});

test("打字屏写了字再点✕先确认；没写字直接关", async ({ page }) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false; // 存下的内容留在手机上，不上传
  await page.getByRole("button", { name: /打字记录/ }).click();
  const typing = page.getByRole("dialog", { name: "打字记录" });
  await typing.getByRole("button", { name: "关闭" }).click();
  await expect(typing).toHaveCount(0); // 空的：直接关
  await expect(page.getByRole("dialog", { name: "放弃这段文字？" })).toHaveCount(0);

  await page.getByRole("button", { name: /打字记录/ }).click();
  await typing.getByLabel("记录内容").fill("Casa Brisa 的 Marco");
  await typing.getByRole("button", { name: "关闭" }).click();
  const confirm = page.getByRole("dialog", { name: "放弃这段文字？" });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByText("写好的内容不会保存。")).toBeVisible();
  await shoot(page, "14-typing-discard-confirm");
  await confirm.getByRole("button", { name: "继续写" }).click();
  await expect(typing.getByLabel("记录内容")).toHaveValue("Casa Brisa 的 Marco");
  await typing.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "放弃", exact: true }).click();
  await expect(typing).toHaveCount(0);
  expect((await localCounts(page)).items).toBe(0);
});

test("核对文字：补充给已有客户没选人就关掉面板，再点这一项（或按空格）能重新打开", async ({
  page,
}) => {
  const state = backend({
    pending: {
      retry: [],
      review: [
        {
          id: "a0000000-0000-4000-8000-000000000003",
          content: "汉堡的 Nordlicht，联系人 Lena",
          original_content: "汉堡的 Nordlicht，联系人 Lena",
          capture_kind: "voice",
          captured_at: "2026-03-12T08:14:00Z",
          created_by: USER_ID,
          created_by_name: "王小雨",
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
  });
  await stub(page, state);
  await page.goto("/inbox/review/a0000000-0000-4000-8000-000000000003");
  const sheet = page.getByRole("dialog", { name: "选择客户" });
  await page.getByText("补充给已有客户…").click();
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "关闭" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.locator("#choice-existing")).toBeChecked();
  await page.getByText("补充给已有客户…").click();
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "关闭" }).click();
  await page.locator("#choice-existing").focus();
  await page.keyboard.press("Space");
  await expect(sheet).toBeVisible();
});

test("名字很长时记录首页、待处理、核对文字在 360 宽不横向溢出", async ({ page }) => {
  const longCompany = "深圳市恒信厨具进出口有限公司";
  const longGerman = "Nordwestdeutsche Haushaltswarengesellschaft mbH";
  const state = backend({
    pending: {
      retry: [],
      review: [
        {
          id: "a0000000-0000-4000-8000-000000000004",
          content: "汉堡的 Nordlicht，联系人 Lena",
          original_content: "汉堡的 Nordlicht，联系人 Lena",
          capture_kind: "voice",
          captured_at: "2026-03-12T08:14:00Z",
          created_by: "9d1c0e4a-2222-4a2b-8c3d-000000000009",
          created_by_name: "Maximilian-Alexander von Hohenzollern-Sigmaringen",
          is_mine: false,
          resolution: "needs_selection",
        },
      ],
      confirm: [
        {
          draft_id: "d0000000-0000-4000-8000-000000000001",
          lead_id: "1ead0000-0000-4000-8000-000000000002",
          company: `${longCompany}${longCompany}`,
          contact_name: "陈经理",
          created_at: "2026-03-12T08:30:00Z",
        },
      ],
      processing: [],
      notes_count: 0,
      needs_action: 2,
      exhibition_timezone: "Europe/Berlin",
    },
  });
  await stub(page, state);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await typeRecord(page, "长名字客户的补充");
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();
  // 把这一条改成“补充给一位名字很长的客户”、存了 6 天半（首页出现横幅），直接改 IndexedDB。
  await page.evaluate(
    ({ name, savedAt }) =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction("items", "readwrite");
          const store = tx.objectStore("items");
          const all = store.getAll();
          all.onsuccess = () => {
            for (const item of all.result)
              store.put({
                ...item,
                firstSavedAt: savedAt,
                capturedAt: savedAt,
                target: {
                  kind: "lead",
                  leadId: "1ead0000-0000-4000-8000-000000000003",
                  leadName: name,
                },
              });
          };
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
    {
      name: `${longCompany} 陈经理 ${longGerman}`,
      savedAt: new Date(NOW.getTime() - 6.5 * 86400_000).toISOString(),
    },
  );
  state.online = true;
  state.submitStatus = 503; // 联网读页面，但这一条一直传不上去：留在“还在手机上”
  await page.reload();
  await expect(page.getByRole("main").getByText(longGerman, { exact: false })).toBeVisible();
  await expect(page.getByRole("main").getByRole("alert").first()).toBeVisible();
  // 逐个量正文、底部导航和横幅里元素的右边缘，加上整页宽度。
  const overflow = () =>
    page.evaluate(() => {
      let right = 0;
      for (const element of document.querySelectorAll("main *, nav *, [role=alert] *"))
        right = Math.max(right, element.getBoundingClientRect().right);
      // 手机模拟下内容比屏幕宽时，浏览器会缩小整页来放下（innerWidth 变大），所以和 360 比。
      return Math.max(right, document.documentElement.scrollWidth, window.innerWidth) - 360;
    });
  expect(await overflow()).toBeLessThanOrEqual(0);
  // 名字最多两行。
  const nameBox = await page
    .getByRole("main")
    .getByText(longGerman, { exact: false })
    .boundingBox();
  expect(nameBox!.height).toBeLessThanOrEqual(2 * 26);
  await page.getByRole("region", { name: "还在手机上 1 条" }).scrollIntoViewIfNeeded();
  await shoot(page, "15-long-names-record");

  await page.setViewportSize({ width: 360, height: 640 });
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "待处理" })
    .click();
  await expect(page.getByText(/Hohenzollern/)).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);
  const confirmName = await page.getByText(/陈经理 · 深圳市/).boundingBox();
  expect(confirmName!.height).toBeLessThanOrEqual(2 * 26);
  await shoot(page, "16-long-names-inbox");

  await page.setViewportSize({ width: 360, height: 640 });
  await page.getByRole("link", { name: /汉堡的 Nordlicht/ }).click();
  const primary = page.getByRole("button", { name: "文字没问题，开始整理" });
  await expect(primary).toBeVisible();
  const box = await primary.boundingBox();
  expect(box!.height).toBeLessThan(60); // 一行放下
  expect(await overflow()).toBeLessThanOrEqual(0);
  await shoot(page, "17-review-360");
});

test("放弃最后一条内容后同步面板关闭，“已放弃”提示看得见", async ({ page }) => {
  const state = backend({ submitStatus: 422 });
  await stub(page, state);
  await page.goto("/record");
  await typeRecord(page, "展会已经被删除的那一条");
  await expect.poll(() => state.submits.length).toBe(1);
  await page.getByRole("button", { name: /1 条无法上传/ }).click();
  await page.getByRole("button", { name: /放弃这条：/ }).click();
  await page.getByRole("button", { name: "放弃这条", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("已放弃 1 条内容")).toBeVisible();
  await shoot(page, "18-discarded-last");
});

test("两个标签页：A 的内容同步到一半，另一个标签页换成 B 登录——不用 B 的令牌发 A 的内容，A 的内容不被标“无法上传”", async ({
  page,
  context,
}) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await typeRecord(page, "A 的客户：Casa Brisa 的 Marco");
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();

  // 联网，同步开始；/me 的回答先压住（这时它是用 A 的令牌发的）。
  let release: () => void = () => undefined;
  state.holdMe = new Promise<void>((resolve) => (release = resolve));
  const before = state.meRequests;
  state.online = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => state.meRequests).toBeGreaterThan(before);

  // 第二个标签页：同一个浏览器换成 B 登录（共用的登录会话变成 B 的）。
  const tab2 = await context.newPage();
  await stub(tab2, state);
  await tab2.goto("/login");
  await tab2.evaluate(
    (value) => localStorage.setItem("ea-auth-session", value),
    JSON.stringify(sessionFor(OTHER_USER, "min@example.test")),
  );
  release();
  state.holdMe = null;
  await page.waitForTimeout(2000);
  expect(state.submits.filter((sent) => sent.user !== USER_ID)).toEqual([]);
  const item = await page.evaluate(
    () =>
      new Promise<{ blocked: unknown; state: string } | null>((resolve) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const all = open.result.transaction("items").objectStore("items").getAll();
          all.onsuccess = () => resolve(all.result[0] ?? null);
        };
      }),
  );
  expect(item).toMatchObject({ blocked: null, state: "saved" });

  // A 回到这个浏览器（重新登录、打开应用）：用 A 的令牌、存下时的 epoch 正常上传。
  await tab2.evaluate(
    (value) => localStorage.setItem("ea-auth-session", value),
    JSON.stringify(sessionFor(USER_ID, "lena@example.test")),
  );
  // 这个标签页的外壳已经跟着换成了 B；A 重新打开应用。
  await page.reload();
  await expect.poll(() => state.submits.filter((sent) => sent.user === USER_ID).length).toBe(1);
  expect(state.submits.at(-1)?.epoch).toBe(EPOCH);
  await expect(page.getByText("还在手机上 1 条")).toHaveCount(0);
});

/** 手机上 meta 表里有哪些键（外壳副本、看过的说明、最后登录的账号）。 */
function metaKeys(page: Page) {
  return page.evaluate(
    () =>
      new Promise<string[]>((resolve) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const keys = open.result.transaction("meta").objectStore("meta").getAllKeys();
          keys.onsuccess = () => resolve((keys.result as string[]).sort());
        };
      }),
  );
}

/** 看过的说明，加上已删除的内容清单里一条（有客户名称，已告知过，不弹删除后告知）。 */
async function seedNoticeSeen(page: Page) {
  await page.evaluate(
    ({ key, owner, deletedAt }) =>
      new Promise<void>((resolve) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const tx = open.result.transaction(["meta", "deleted"], "readwrite");
          tx.objectStore("meta").put({ key, value: "seen" });
          tx.objectStore("deleted").put({
            itemId: "de1e7ed0-0000-4000-8000-000000000001",
            ownerUserId: owner,
            leadName: "Casa Brisa Marco",
            capturedAt: "2026-03-04T09:00:00Z",
            exhibitionTimeZone: "Europe/Berlin",
            captureKind: "voice",
            deletedAt,
            reason: "expired",
            notified: true,
          });
          tx.oncomplete = () => resolve();
        };
      }),
    { key: `notice_seen:${USER_ID}`, owner: USER_ID, deletedAt: NOW.toISOString() },
  );
}

/** 这个账号的已删除清单有几条。 */
function deletedCount(page: Page) {
  return page.evaluate(
    (owner) =>
      new Promise<number>((resolve) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const all = open.result.transaction("deleted").objectStore("deleted").getAll();
          all.onsuccess = () =>
            resolve(
              all.result.filter((row: { ownerUserId: string }) => row.ownerUserId === owner).length,
            );
        };
      }),
    USER_ID,
  );
}

const ACCOUNT_KEYS = [`notice_seen:${USER_ID}`, "last_session_user", `shell:${USER_ID}`];

test("主动退出登录：删掉手机上这个账号的外壳副本、看过的说明和最后登录的账号", async ({ page }) => {
  await stub(page, backend());
  await page.goto("/me");
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await seedNoticeSeen(page);
  expect(await deletedCount(page)).toBe(1);
  await expect.poll(() => metaKeys(page)).toEqual(expect.arrayContaining(ACCOUNT_KEYS));
  await page.getByRole("button", { name: "退出登录" }).click();
  const confirm = page.getByRole("dialog");
  if (await confirm.isVisible().catch(() => false))
    await confirm.getByRole("button", { name: /退出/ }).last().click();
  await expect(page).toHaveURL(/\/login/);
  await expect
    .poll(async () => (await metaKeys(page)).filter((key) => ACCOUNT_KEYS.includes(key)))
    .toEqual([]);
  // 已删除的内容清单（验收 6“保留到退出登录”，架构师 2026-12-23）：主动退出一律清掉。
  expect(await deletedCount(page)).toBe(0);
});

test("放弃并退出：同样删掉这个账号的外壳副本、看过的说明和最后登录的账号", async ({ page }) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await typeRecord(page, "没传上去的一条");
  state.online = true;
  state.submitStatus = 503;
  await page.getByRole("link", { name: "我的" }).click();
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await seedNoticeSeen(page);
  await expect.poll(() => metaKeys(page)).toEqual(expect.arrayContaining(ACCOUNT_KEYS));
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
  await expect(page).toHaveURL(/\/login/);
  await expect
    .poll(async () => (await metaKeys(page)).filter((key) => ACCOUNT_KEYS.includes(key)))
    .toEqual([]);
  // 已删除的内容清单（验收 6“保留到退出登录”，架构师 2026-12-23）：主动退出一律清掉。
  expect(await deletedCount(page)).toBe(0);
});

test("登录过期（被动退出）：外壳副本、看过的说明和最后登录的账号都留着", async ({ page }) => {
  await stub(page, backend());
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  await seedNoticeSeen(page);
  await expect.poll(() => metaKeys(page)).toEqual(expect.arrayContaining(ACCOUNT_KEYS));
  await page.evaluate(() => window.dispatchEvent(new Event("auth-expired")));
  await expect(page).toHaveURL(/\/login/);
  await page.waitForTimeout(500);
  expect(await metaKeys(page)).toEqual(expect.arrayContaining(ACCOUNT_KEYS));
  expect(await deletedCount(page)).toBe(1);
});

test("被移除成员、还没有当前展会：空状态上面一条“有 N 条内容无法上传”，能看每一条、能放弃，胶囊不说“已全部上传”", async ({
  page,
}) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await typeRecord(page, "离开团队前记下的");
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();
  // 被移除了：联网后读 /me 得到新的个人团队（新的 epoch），里面一个展会都没有。
  state.epoch = "e0000000-0000-4000-8000-0000000000ff";
  state.teamId = "7ea70000-0000-4000-8000-0000000000ff";
  state.noExhibitions = true;
  state.online = true;
  await page.reload();
  const main = page.getByRole("main");
  const banner = main.getByText("有 1 条内容无法上传");
  const empty = main.getByRole("heading", { name: "先建一个展会" });
  await expect(banner).toBeVisible();
  await expect(empty).toBeVisible();
  // (1) 横幅在空状态上面；空状态不变（说明和“新建展会”都在）。
  expect((await banner.boundingBox())!.y).toBeLessThan((await empty.boundingBox())!.y);
  await expect(main.getByText(/记录和客户都按展会归档/)).toBeVisible();
  await expect(main.getByRole("link", { name: "新建展会" })).toBeVisible();
  await expect(main.getByText(/你已不在“Nordwind 外贸”团队里/)).toBeVisible();
  // (3) 右上角的胶囊和正常首页一样是“1 条无法上传”，不说“已全部上传”。
  await expect(page.getByRole("button", { name: /1 条无法上传/ })).toBeVisible();
  await expect(page.getByText("已全部上传")).toHaveCount(0);
  expect(state.submits).toHaveLength(0);
  await shoot(page, "19-removed-no-exhibition");

  // (2) 胶囊打开的同步面板列出这一条，可以单条放弃（没有当前展会也一样）。
  await page.getByRole("button", { name: /1 条无法上传/ }).click();
  const panel = page.getByRole("dialog", { name: "还有 1 条在这台手机上" });
  await expect(panel.getByText("未命名客户 · 文字")).toBeVisible();
  await expect(panel.getByRole("button", { name: /放弃这条：未命名客户 · 文字/ })).toBeVisible();
  await panel.getByRole("button", { name: "关闭" }).click();

  // 横幅下的“放弃这 1 条”：直接是二次确认；放弃后横幅消失，空状态还在。
  await main.getByRole("button", { name: "放弃这 1 条" }).click();
  const confirm = page.getByRole("dialog", { name: "放弃这 1 条内容？" });
  await expect(confirm).toBeVisible();
  await shoot(page, "20-removed-no-exhibition-discard");
  await confirm.getByRole("button", { name: "放弃这 1 条" }).click();
  await expect(page.getByText("已放弃 1 条内容")).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(empty).toBeVisible();
  await expect(page.getByText("已全部上传")).toBeVisible();
});

test("离线“放弃并退出”：原地显示“已退出登录”，没有上一个账号的数据；返回不回来；连上且登录页打得开才转到 /login", async ({
  page,
  context,
}) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByText("法兰克福春季家居展").first()).toBeVisible();
  state.online = false;
  await context.setOffline(true);
  await typeRecord(page, "Casa Brisa 的 Marco，要竹制砧板");
  await context.setOffline(false);
  await page.getByRole("link", { name: "我的" }).click();
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await expect(page.getByText("Nordwind 外贸").first()).toBeVisible();

  await context.setOffline(true);
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();

  // 1. 原地显示已退出（不是浏览器的离线页），焦点在标题。
  const title = page.getByRole("heading", { name: "已退出登录", level: 1 });
  await expect(title).toBeVisible();
  await expect(title).toBeFocused();
  await expect(
    page.getByText("现在连接不上，登录页暂时打不开。连上后会自动转到登录页。"),
  ).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/login"); // 这条历史记录已换成登录页
  // 2. 页面里没有上一个账号的任何东西。
  const noOldData = async () => {
    const html = await page.content();
    for (const old of [
      "法兰克福春季家居展",
      "Nordwind",
      "王小雨",
      "lena@example.test",
      "Casa Brisa",
    ])
      expect(html).not.toContain(old);
    await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  };
  await noOldData();
  await shoot(page, "21-signed-out-offline");

  // 去登录：还是连接不上 → 不动，出一行提示，按钮可以再点。
  await page.getByRole("button", { name: "去登录" }).click();
  await expect(page.getByRole("main").getByRole("alert")).toHaveText(
    "还是连接不上，请检查网络后再试一次。",
  );
  await expect(title).toBeVisible();
  await shoot(page, "22-signed-out-retry-failed");

  // 3. 返回（一次、再三次）：一直留在这一页，不会回到已登录的页面，也不会落到浏览器的离线页。
  await expectBackStays(page, 1);
  await noOldData();
  await expectBackStays(page, 3);
  await noOldData();

  // 4. 网卡连上了但登录页还打不开：不动。
  await page.route("**/login", (route) => route.abort("connectionfailed"));
  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event("online"))).catch(() => undefined);
  await page.waitForTimeout(800);
  await expect(title).toBeVisible();

  // 登录页打得开：自动转到 /login。
  await page.unroute("**/login");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "已退出登录" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^登录$/ })).toBeVisible();
});

test("在线退出：和以前一样直接转到登录页，不显示“已退出登录”", async ({ page }) => {
  await stub(page, backend());
  await page.goto("/me");
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "已退出登录" })).toHaveCount(0);
});

/** 按 `times` 次“返回”，每次之后都还是“已退出登录”，不是浏览器的离线页。 */
async function expectBackStays(page: Page, times: number) {
  for (let i = 0; i < times; i += 1) {
    await page.goBack({ timeout: 3000 }).catch(() => undefined);
    await page.waitForTimeout(300);
    expect(page.url()).not.toMatch(/^chrome-error:/);
    await expect(page.getByRole("heading", { name: "已退出登录", level: 1 })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "主导航" })).toHaveCount(0);
  }
}

test("离线“直接退出”（整页打开的“我的”）：返回一次、三次都留在“已退出登录”，连上后到登录页", async ({
  page,
  context,
}) => {
  await stub(page, backend());
  // 两次整页打开：“我的”之前那条历史记录属于别的文档（QA EA-QA-21 第 3 次中期的复现条件）。
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  await page.goto("/me");
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await context.setOffline(true);
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("heading", { name: "已退出登录", level: 1 })).toBeVisible();
  await expectBackStays(page, 1);
  await expectBackStays(page, 3);
  expect(await page.content()).not.toContain("Nordwind");
  await context.setOffline(false);
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "已退出登录" })).toHaveCount(0);
});

test("在线退出、登录页很慢（4 秒）：只请求一次 /login，前面没有额外的检查", async ({ page }) => {
  await stub(page, backend());
  await page.goto("/me");
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  let loginRequests = 0;
  await page.route(
    (url) => url.pathname === "/login",
    async (route) => {
      loginRequests += 1;
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await route.continue();
    },
  );
  const started = Date.now();
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 });
  await expect(page.getByRole("button", { name: /^登录$/ })).toBeVisible({ timeout: 15_000 });
  const elapsed = Date.now() - started;
  expect(loginRequests).toBe(1);
  expect(elapsed).toBeLessThan(7000);
  await expect(page.getByRole("heading", { name: "已退出登录" })).toHaveCount(0);
});

/** 登录会话还在不在（Supabase 存在 localStorage 里的那一项；只读，不写）。 */
function storedSession(page: Page) {
  return page.evaluate(() => localStorage.getItem("ea-auth-session"));
}

test("退出请求卡住：约 5 秒后按“没有回应”在本机完成退出，显示“已退出登录”，会话和账号数据都清掉", async ({
  page,
}) => {
  await stub(page, backend());
  await page.goto("/me");
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await seedNoticeSeen(page);
  await expect.poll(() => metaKeys(page)).toEqual(expect.arrayContaining(ACCOUNT_KEYS));
  // 退出请求一直不回答（不 fulfill）。
  await page.route("**/auth/v1/logout**", () => new Promise<void>(() => undefined));
  const started = Date.now();
  const button = page.getByRole("button", { name: "退出登录" });
  await button.click();
  // 等的时候按钮是“进行中”，再点也不会再发一次。
  await expect(button).toBeDisabled();
  await expect(page.getByRole("heading", { name: "已退出登录", level: 1 })).toBeVisible({
    timeout: 6500,
  });
  expect(Date.now() - started).toBeLessThan(6500);
  expect(await storedSession(page)).toBeNull();
  await expect
    .poll(async () => (await metaKeys(page)).filter((key) => ACCOUNT_KEYS.includes(key)))
    .toEqual([]);
  expect(await deletedCount(page)).toBe(0);
  expect(await page.content()).not.toContain("Nordwind");
  // 会话是 auth-js 自己删的（测试没有写 localStorage）：重新打开需要登录的页面，认证层没有会话，去登录页。
  await page.goto("/record");
  await expect(page).toHaveURL(/\/login/);
});

test("在线退出、退出请求回 500：照常转到登录页（只请求一次 /login），不显示“已退出登录”", async ({
  page,
}) => {
  await stub(page, backend());
  await page.goto("/me");
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await page.route("**/auth/v1/logout**", (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"x"}' }),
  );
  let loginRequests = 0;
  await page.route(
    (url) => url.pathname === "/login",
    async (route) => {
      loginRequests += 1;
      await route.continue();
    },
  );
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("button", { name: /^登录$/ })).toBeVisible();
  await expect(page.getByRole("heading", { name: "已退出登录" })).toHaveCount(0);
  expect(loginRequests).toBe(1);
  expect(await storedSession(page)).toBeNull();
});

test("navigator.onLine 误报离线、服务器其实到得了：“去登录”真的试一次，转到登录页", async ({
  page,
  context,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "onLine", {
      configurable: true,
      get() {
        return !(window as unknown as { __forceOffline?: boolean }).__forceOffline;
      },
    });
  });
  await stub(page, backend());
  await page.goto("/me");
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { __forceOffline?: boolean }).__forceOffline = true;
  });
  await context.setOffline(true);
  // 替身路由在离线时也会回答：让退出请求像真的断网一样失败。
  await page.route("**/auth/v1/logout**", (route) => route.abort("internetdisconnected"));
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("heading", { name: "已退出登录", level: 1 })).toBeVisible();
  // 网络恢复了，但 navigator.onLine 还说离线。
  await context.setOffline(false);
  await page.waitForTimeout(500);
  await page.getByRole("button", { name: "去登录" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await expect(page.getByRole("heading", { name: "已退出登录" })).toHaveCount(0);
});

/** 把存着的会话的 expires_at 改到过去（离线久了访问令牌过期，没法续）。 */
async function expireStoredSession(page: Page) {
  await page.evaluate(() => {
    const raw = localStorage.getItem("ea-auth-session");
    if (!raw) throw new Error("no stored session");
    const session = JSON.parse(raw) as { expires_at: number };
    session.expires_at = Math.floor(Date.now() / 1000) - 600;
    localStorage.setItem("ea-auth-session", JSON.stringify(session));
  });
}

/** 联网后打开 /record：去登录页并停在那里，没有请求带着旧账号的令牌或刷新令牌。 */
async function expectAccountGone(page: Page, context: import("@playwright/test").BrowserContext) {
  const oldToken = fakeJwt(USER_ID);
  const leaked: string[] = [];
  page.on("request", (request) => {
    const auth = request.headers()["authorization"] ?? "";
    const body = request.postData() ?? "";
    if (auth.includes(oldToken) || body.includes("ea08-refresh")) leaked.push(request.url());
  });
  await context.setOffline(false);
  // 连上后“已退出登录”页自己转到登录页（网址早已是 /login，等登录页真的出来）；再打开需要登录的页面。
  await expect(page.getByRole("button", { name: /^登录$/ })).toBeVisible({ timeout: 15_000 });
  await page.goto("/record");
  await expect(page).toHaveURL(/\/login/);
  await page.waitForTimeout(1500);
  await expect(page).toHaveURL(/\/login/);
  expect(await page.evaluate(() => localStorage.getItem("ea-auth-session"))).toBeNull();
  expect(leaked).toEqual([]);
}

test("离线、访问令牌已过期时“直接退出”：会话从存储里删掉，显示“已退出登录”，联网后不会被登录回来", async ({
  page,
  context,
}) => {
  await stub(page, backend());
  await page.goto("/me");
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await context.setOffline(true);
  await expireStoredSession(page);
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("heading", { name: "已退出登录", level: 1 })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("ea-auth-session"))).toBeNull();
  await expectAccountGone(page, context);
});

test("离线、访问令牌已过期时“放弃并退出”：会话从存储里删掉，显示“已退出登录”，联网后不会被登录回来", async ({
  page,
  context,
}) => {
  const state = backend();
  await stub(page, state);
  // 固定时钟下 auth-js 刷新令牌的退避重试永远不结束（真实时间约 25 秒）：放弃时如果还等同步这一轮，
  // 这个测试就会卡住——令牌不可能刷新时不等（PO 2026-12-24），2 秒内完成。
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await typeRecord(page, "没传上去的一条");
  await page.getByRole("link", { name: "我的" }).click();
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await context.setOffline(true);
  await expireStoredSession(page);
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
  const started = Date.now();
  await page.getByRole("button", { name: "放弃这 1 条并退出" }).click();
  await expect(page.getByRole("heading", { name: "已退出登录", level: 1 })).toBeVisible({
    timeout: 2000,
  });
  expect(Date.now() - started).toBeLessThan(2000);
  expect(await page.evaluate(() => localStorage.getItem("ea-auth-session"))).toBeNull();
  expect(await localItemCount(page)).toBe(0);
  await expectAccountGone(page, context);
});

/** 手机上还有几条内容（所有账号）。 */
function localItemCount(page: Page) {
  return page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const count = open.result.transaction("items").objectStore("items").count();
          count.onsuccess = () => resolve(count.result);
        };
      }),
  );
}

test("被移除成员（16-05）离线、访问令牌已过期时退出：2 秒内完成，内容和会话都删掉，联网后不会被登录回来", async ({
  page,
  context,
}) => {
  const state = backend();
  await stub(page, state);
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  state.online = false;
  await typeRecord(page, "离开团队前记下的");
  // 被移除：epoch 变了，这一条成了“无法上传”。
  state.epoch = "e0000000-0000-4000-8000-0000000000ff";
  state.teamId = "7ea70000-0000-4000-8000-0000000000ff";
  state.online = true;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("button", { name: /1 条无法上传/ })).toBeVisible();
  await page.getByRole("link", { name: "我的" }).click();
  await expect(page.getByRole("button", { name: "退出登录" })).toBeVisible();
  await context.setOffline(true);
  await expireStoredSession(page);
  await page.getByRole("button", { name: "退出登录" }).click();
  await expect(page.getByRole("dialog", { name: "退出后，这 1 条内容会被删除" })).toBeVisible();
  const started = Date.now();
  await page.getByRole("button", { name: "删除这 1 条并退出" }).click();
  await expect(page.getByRole("heading", { name: "已退出登录", level: 1 })).toBeVisible({
    timeout: 2000,
  });
  expect(Date.now() - started).toBeLessThan(2000);
  expect(await page.evaluate(() => localStorage.getItem("ea-auth-session"))).toBeNull();
  expect(await localItemCount(page)).toBe(0);
  await expectAccountGone(page, context);
});

test("旧存储键（sb-…-auth-token）里的会话：打开应用时删掉，新键里的会话不动", async ({ page }) => {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("legacy-seeded")) {
      localStorage.setItem(
        "sb-127-auth-token",
        JSON.stringify({ access_token: "old", refresh_token: "old-refresh", expires_at: 1 }),
      );
      localStorage.setItem("sb-127-auth-token-code-verifier", "verifier");
      sessionStorage.setItem("legacy-seeded", "1");
    }
  });
  await stub(page, backend());
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  const keys = await page.evaluate(() => Object.keys(localStorage));
  expect(keys).not.toContain("sb-127-auth-token");
  expect(keys).not.toContain("sb-127-auth-token-code-verifier");
  expect(keys).toContain("ea-auth-session");
});

test("选择客户：两位没有名字和公司的客户写“未命名客户 · 记录时间”，两个不同，不显示 ID", async ({
  page,
}) => {
  const unnamed = (id: string, values: Record<string, unknown>) => ({
    id,
    exhibition_id: FAIR,
    conversation_id: `c-${id}`,
    version: 1,
    confirmed_data: null,
    draft_data: null,
    ...values,
  });
  const state = backend({
    pending: {
      retry: [],
      review: [
        {
          id: "a0000000-0000-4000-8000-000000000009",
          content: "又来了一位，没留名片",
          original_content: "又来了一位，没留名片",
          capture_kind: "voice",
          captured_at: "2026-03-12T08:50:00Z",
          created_by: USER_ID,
          created_by_name: "王小雨",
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
    leads: [
      unnamed("1ead0000-0000-4000-8000-0000000000a1", {
        first_captured_at: "2026-03-12T08:14:00Z",
        created_at: "2026-03-12T08:14:05Z",
      }),
      unnamed("1ead0000-0000-4000-8000-0000000000b2", {
        first_captured_at: null,
        created_at: "2026-03-12T09:41:00Z",
      }),
    ],
  });
  await stub(page, state);
  await page.setViewportSize({ width: 360, height: 640 });
  await page.goto("/inbox/review/a0000000-0000-4000-8000-000000000009");
  await page.getByText("补充给已有客户…").click();
  const sheet = page.getByRole("dialog", { name: "选择客户" });
  await expect(sheet.getByRole("button", { name: "未命名客户 · 03-12 09:14" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "未命名客户 · 03-12 10:41" })).toBeVisible();
  expect(await sheet.innerText()).not.toMatch(/1ead0000/);
  if (process.env.SHELL_SCREENSHOTS)
    await page.screenshot({
      path: path.join(SHOT_DIR, "23-select-customer-unnamed-360x640-android-pixel.png"),
    });
});

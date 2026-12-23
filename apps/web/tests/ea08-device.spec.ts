import { expect, test, type Page, type Route } from "@playwright/test";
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
  submits: { body: Record<string, unknown>; epoch: string | null }[];
  reviews: Record<string, unknown>[];
  pending: Record<string, unknown>;
  leads: Record<string, unknown>[];
  submitStatus: number;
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
    ...values,
  };
}

function fakeJwt(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400;
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: USER_ID, exp, role: "authenticated" })}.sig`;
}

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
  const session = {
    access_token: fakeJwt(),
    refresh_token: "ea08-refresh",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400,
    user: { id: USER_ID, aud: "authenticated", role: "authenticated", email: "lena@example.test" },
  };
  // 只在第一次打开时写入登录会话：退出登录后再打开页面不会被重新登录。
  await page.addInitScript((value) => {
    if (!sessionStorage.getItem("ea08-seeded")) {
      localStorage.setItem("sb-127-auth-token", value);
      sessionStorage.setItem("ea08-seeded", "1");
    }
  }, JSON.stringify(session));
  await page.route("http://127.0.0.1:54399/auth/v1/**", (route) =>
    route.fulfill({ status: route.request().method() === "POST" ? 204 : 200, body: "" }),
  );
  await page.route("**/api/v1/**", async (route) => {
    if (!state.online) return route.abort("internetdisconnected");
    const request = route.request();
    const url = new URL(request.url());
    const p = url.pathname.replace("/api/v1", "");
    const method = request.method();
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
            name: "OpenRouter",
            outside_mainland_china: true,
          },
        },
      });
    if (p === "/profile") return json(route, { last_exhibition_id: FAIR });
    if (p === "/exhibitions") return json(route, { items: [fair], next_offset: null });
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
      return json(route, { items: state.leads, next_offset: null });
    if (p === `/conversations/${NOTES}/messages` && method === "POST") {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.submits.push({ body, epoch: request.headers()["x-membership-epoch"] ?? null });
      if (state.submitStatus !== 201)
        return json(
          route,
          {
            error: {
              code: state.submitStatus === 409 ? "MEMBERSHIP_EPOCH_MISMATCH" : "X",
              message: "x",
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
  await expect(page.getByRole("button", { name: /拍名片/ })).toHaveCount(0); // EA-09 之前不显示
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
  // 断网也能退出（ea08c 第 5 点）：本机登录状态已经清掉；连上网络后打开应用回到登录页。
  // 退出后要跳到登录页；断网时这次跳转打不开页面（没有 Service Worker），连上网络再打开应用。
  await page
    .waitForURL((url) => !url.pathname.startsWith("/me"), { waitUntil: "commit" })
    .catch(() => undefined);
  await page.context().setOffline(false);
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

test("第一次录音前：数据去向说明（按配置选写法），“先不录”不录音", async ({ page }) => {
  await stub(page, backend());
  await page.goto("/record");
  await page.getByRole("button", { name: /说一位客户/ }).click();
  const notice = page.getByRole("dialog", { name: "录音和文字会去哪里" });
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

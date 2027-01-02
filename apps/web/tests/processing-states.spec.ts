import { expect, test, type Page, type Route } from "./support/test";
import path from "node:path";

/*
 * EA-05+06 / EA-06b 的界面状态（states.md §4.2，样稿 19）：用替身后端在浏览器里拦截 /api/v1，
 * 和 app-shell.spec.ts 一样由 playwright.shell.config.ts 运行，不需要真实后端。
 * 验证的是“服务器给什么状态，界面怎么显示、发什么请求”；服务器行为见 backend/tests/test_async_processing.py。
 * 加 PROCESSING_SCREENSHOTS=1 时把 360×640、390×844 截图写到 docs/ux/screenshots/ea-05-06-review/。
 */

const NOW = new Date("2026-03-12T09:40:00Z");
const USER_ID = "7d1c0e4a-1111-4a2b-8c3d-000000000001";
const FAIR = "e1a0c0de-0000-4000-8000-00000000000a";
const LEAD_ID = "1ead0000-0000-4000-8000-000000000001";
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-05-06-review");

type State = "processed" | "processing" | "failed";
type Effect = "none" | "rebuild" | "discard";

function message(sequence: number, content: string, state: State, effect: Effect = "none") {
  return {
    id: `m0000000-0000-4000-8000-00000000000${sequence}`,
    client_message_id: `c0000000-0000-4000-8000-00000000000${sequence}`,
    content,
    recorded_at: `2026-03-12T09:${String(10 + sequence * 7).padStart(2, "0")}:00Z`,
    sequence,
    can_delete: true,
    processing_state: state,
    delete_effect: effect,
  };
}

const FIELDS = {
  company: "Nordlicht GmbH",
  contact_name: "Lena Vogt",
  country: "德国",
  city: null,
  contact_details: null,
  business_type: null,
  product: "硅胶折叠收纳盒",
  requirements: null,
  quantity: "每色 2000 个",
  moq: null,
  target_price: "1.8 欧",
  delivery_requirement: null,
  next_action: null,
  owner_name: null,
  follow_up_date: null,
  follow_up_date_raw: null,
  notes: null,
};

function draft(id: string, revision = 1, quantity = "每色 2000 个") {
  return {
    id,
    revision,
    base_version: 0,
    status: "pending",
    candidate_data: { ...FIELDS, quantity },
    can_edit: true,
    can_confirm: true,
  };
}

function lead(overrides: Record<string, unknown> = {}) {
  return {
    id: LEAD_ID,
    exhibition_id: FAIR,
    exhibition_name: "法兰克福春季家居展",
    conversation_id: "c0000000-0000-4000-8000-0000000000aa",
    version: 0,
    confirmed_data: null,
    draft: draft("d0000000-0000-4000-8000-000000000001"),
    older_messages_before: null,
    messages: [
      message(1, "汉堡的进口商，要硅胶折叠收纳盒三种颜色。", "processed", "rebuild"),
      message(2, "补充：每色 2000 个，目标价 1.8 欧。", "processed", "rebuild"),
    ],
    processing: idle(),
    ...overrides,
  };
}

function idle() {
  return {
    state: "idle",
    count: 0,
    run_id: null,
    error_code: null,
    failure_kind: null,
    has_pending_draft: true,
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

type Handler = (route: Route, method: string, p: string) => Promise<void | false> | void | false;

/** 登录会话 + 外壳需要的固定接口；``handler`` 返回 false 时走默认回答。 */
async function stub(page: Page, handler: Handler) {
  await page.clock.setFixedTime(NOW);
  const session = {
    access_token: fakeJwt(),
    refresh_token: "shell-refresh",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400,
    user: { id: USER_ID, aud: "authenticated", role: "authenticated", email: "lena@example.test" },
  };
  await page.addInitScript((value) => {
    localStorage.setItem("ea-auth-session", value);
  }, JSON.stringify(session));
  await page.route("http://127.0.0.1:54399/auth/v1/**", (route) =>
    route.fulfill({ status: 200, body: "" }),
  );
  await page.route("**/api/v1/**", async (route) => {
    const method = route.request().method();
    const p = new URL(route.request().url()).pathname.replace("/api/v1", "");
    if ((await handler(route, method, p)) !== false) return;
    if (p === "/me")
      return json(route, {
        user_id: USER_ID,
        display_name: "Lena",
        role: "admin",
        membership_epoch: "5e5e0000-0000-4000-8000-000000000001",
        team: { id: "7ea70000-0000-4000-8000-000000000001", name: "Lena 的团队", can_edit: true },
      });
    if (p === "/profile") return json(route, { name: "Lena", last_exhibition_id: FAIR });
    if (p === "/exhibitions")
      return json(route, {
        items: [
          {
            id: FAIR,
            name: "法兰克福春季家居展",
            timezone: "Europe/Berlin",
            start_date: "2026-03-11",
            end_date: "2026-03-14",
            default_owner_name: null,
            can_edit: true,
          },
        ],
        next_offset: null,
      });
    return json(route, { error: { code: "NOT_STUBBED", message: `${method} ${p}` } }, 500);
  });
}

/** PROCESSING_SCREENSHOTS=1 时两个视口各截一张（首屏）；``target`` 给出时先滚到它。 */
async function shoot(page: Page, name: string, target?: ReturnType<Page["locator"]>) {
  if (process.env.PROCESSING_SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  for (const viewport of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    if (target) await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${SHOT_DIR}/${name}-${viewport.width}x${viewport.height}.png` });
  }
  if (original) await page.setViewportSize(original);
}

async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

test.use({ viewport: { width: 390, height: 844 } });

test("刚补充完：新记录“整理中”，横幅“正在整理”，不调用整理接口", async ({ page }) => {
  let current = lead();
  const calls: string[] = [];
  await stub(page, (route, method, p) => {
    if (method === "POST") calls.push(p);
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p === `/conversations/${current.conversation_id}/messages` && method === "POST") {
      // 和服务器一样带回这条内容的编号：手机只认得出它才算传成功（EA-CLOUD-06）。
      const added = {
        ...message(3, "样品寄汉堡仓库，下周三前发报价。", "processing"),
        client_message_id: route.request().postDataJSON().client_message_id,
      };
      current = lead({
        messages: [...current.messages, added],
        processing: { ...idle(), state: "processing", count: 1, run_id: "r1" },
      });
      return json(route, { ...added, processing: current.processing }, 201);
    }
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  // EA-08：“补充一条”先存进手机，联网后自动补充给这位客户（PO Q4），提交后服务器登记整理。
  await page.getByRole("button", { name: "打字", exact: true }).click();
  await page.getByLabel("记录内容").fill("样品寄汉堡仓库，下周三前发报价。");
  await page.getByRole("button", { name: "存下来" }).click();
  const banner = page.getByRole("status").filter({ hasText: "正在整理 1 条记录" });
  await expect(banner).toContainText("不用等，可以先去记下一位客户。");
  await expect(page.getByRole("article", { name: "第 3 条记录" })).toContainText("整理中");
  await expect(page.getByRole("article", { name: "第 1 条记录" })).not.toContainText("整理");
  await expect(page.getByText("存到手机后自动上传，补充给这位客户，不用等。")).toBeVisible();
  expect(calls.filter((p) => p.endsWith("/process"))).toEqual([]);
  await noHorizontalOverflow(page);
  await shoot(page, "01-processing");
});

test("整理失败：横幅带原因句和“重新整理”，点了一次请求后进入整理中", async ({ page }) => {
  let current = lead({
    messages: [
      message(1, "汉堡的进口商，要硅胶折叠收纳盒三种颜色。", "processed", "rebuild"),
      message(2, "补充：每色 2000 个，目标价 1.8 欧。", "failed"),
      message(3, "样品寄汉堡仓库，下周三前发报价。", "failed"),
    ],
    processing: { ...idle(), state: "failed", count: 2, failure_kind: "temporary" },
  });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const retries: unknown[] = [];
  await stub(page, async (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p === `/leads/${LEAD_ID}/process` && method === "POST") {
      retries.push(route.request().postDataJSON());
      await held;
      current = lead({
        messages: current.messages.map((m) =>
          m.processing_state === "failed" ? { ...m, processing_state: "processing" } : m,
        ),
        processing: { ...idle(), state: "processing", count: 2, run_id: "r2" },
      });
      return json(
        route,
        { run: { id: "r2", status: "running" }, processing: current.processing },
        202,
      );
    }
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  const banner = page.getByRole("alert").filter({ hasText: "有 2 条记录整理失败" });
  await expect(banner).toContainText("AI 这次没整理出来，可以过一会儿再试。");
  await expect(banner).toContainText("原文已保存，不会丢。这 2 条的内容还没有进到客户资料里。");
  await expect(page.getByRole("article", { name: "第 2 条记录" })).toContainText("整理失败");
  // 有失败时也能继续补充（EA-06）。
  await expect(page.getByRole("button", { name: "打字", exact: true })).toBeEnabled();
  await noHorizontalOverflow(page);
  await shoot(page, "02-failed-temporary");
  await page.getByRole("button", { name: "重新整理" }).click();
  await expect(page.getByRole("button", { name: "正在提交…" })).toBeDisabled();
  await shoot(page, "05-retry-submitting");
  release();
  await expect(page.getByRole("status").filter({ hasText: "正在整理 2 条记录" })).toBeVisible();
  await expect(page.getByRole("article", { name: "第 3 条记录" })).toContainText("整理中");
  expect(retries).toHaveLength(1);
  expect(Object.keys(retries[0] as object)).toEqual(["attempt_id"]);
});

test("三种失败类别的原因句", async ({ page }) => {
  let kind = "not_configured";
  let pending = true;
  await stub(page, (route, _method, p) => {
    if (p === `/leads/${LEAD_ID}`)
      return json(
        route,
        lead({
          draft: pending ? draft("d0000000-0000-4000-8000-000000000001") : null,
          messages: [message(1, "原文", "failed")],
          processing: {
            ...idle(),
            state: "failed",
            count: 1,
            failure_kind: kind,
            has_pending_draft: pending,
          },
        }),
      );
    return false;
  });
  const reason = () => page.getByRole("alert").filter({ hasText: "有 1 条记录整理失败" });
  await page.goto(`/leads/${LEAD_ID}`);
  await expect(reason()).toContainText("AI 服务暂时用不了，请稍后再重新整理。");
  await shoot(page, "03-failed-not-configured");
  kind = "data_invalid";
  await page.reload();
  await expect(reason()).toContainText("请先检查并保存待确认的资料，再重新整理。");
  await shoot(page, "04-failed-data-invalid");
  pending = false;
  await page.reload();
  await expect(reason()).toContainText("请截图告诉团队管理员。");
  await expect(page.getByRole("button", { name: "重新整理" })).toBeVisible();
});

test("表单有没保存的修改时来了新结果：不替换表单，提示并可放弃修改载入新结果", async ({ page }) => {
  let current = lead({
    messages: [
      message(1, "汉堡的进口商。", "processed", "rebuild"),
      message(2, "每色 2000 个。", "processing"),
    ],
    processing: { ...idle(), state: "processing", count: 1, run_id: "r3" },
  });
  let saves = 0;
  await stub(page, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      saves++;
      return json(
        route,
        {
          error: {
            code: "DRAFT_STATE_CHANGED",
            message: "这份草稿已有更新的整理结果，你的输入仍保留在页面。",
            retryable: false,
            details: { reason: "DRAFT_SUPERSEDED" },
          },
        },
        409,
      );
    }
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  await page.getByLabel("目标价格", { exact: true }).fill("我手动写的价格");
  // 后台整理完成：新草稿出现（轮询约 4 秒一次）。
  current = lead({
    draft: draft("d0000000-0000-4000-8000-000000000002", 1, "每色 3000 个"),
    messages: [
      message(1, "汉堡的进口商。", "processed"),
      message(2, "每色 2000 个。", "processed"),
    ],
  });
  const notice = page.getByText("你正在改的是旧的一份，保存不了。");
  await expect(notice).toBeVisible({ timeout: 10_000 });
  await expect(page.getByLabel("目标价格", { exact: true })).toHaveValue("我手动写的价格");
  await shoot(page, "07-newer-result", notice);
  await page.getByRole("button", { name: "存草稿" }).click();
  const conflict = page.getByRole("alert").filter({ hasText: "这次没有保存。有新的整理结果" });
  await expect(conflict).toBeVisible();
  await expect(page.getByLabel("目标价格", { exact: true })).toHaveValue("我手动写的价格");
  await shoot(page, "16-draft-superseded", conflict);
  expect(saves).toBe(1);
  await conflict.getByRole("button", { name: "放弃我的修改，载入新结果" }).click();
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");
  await expect(page.getByLabel("目标价格", { exact: true })).toHaveValue("1.8 欧");
  await expect(notice).toHaveCount(0);
  // PO 决定：焦点落到“核对整理结果”标题（tabindex=-1）。
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toBeFocused();
  // 表单有没保存的修改时来的新结果，不弹“整理好了，请核对。”（Designer 复核第 8 处）。
  await expect(page.getByText("整理好了，请核对。")).toHaveCount(0);
});

test("保存返回 RECORD_DELETED：按钮上方红色提示，没有按钮", async ({ page }) => {
  await stub(page, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`)
      return json(
        route,
        lead({
          messages: [message(1, "汉堡的进口商。", "processed", "rebuild")],
        }),
      );
    if (p.startsWith("/lead-drafts/") && method === "PATCH")
      return json(
        route,
        {
          error: {
            code: "DRAFT_STATE_CHANGED",
            message: "这份草稿已作废，正在按剩下的记录重新整理。",
            retryable: false,
            details: { reason: "RECORD_DELETED" },
          },
        },
        409,
      );
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  await page.getByLabel("目标价格", { exact: true }).fill("我的修改");
  await page.getByRole("button", { name: "存草稿" }).click();
  const conflict = page.getByRole("alert").filter({ hasText: "有记录被删除，资料正在重新整理。" });
  await expect(conflict).toBeVisible();
  await expect(conflict.getByRole("button")).toHaveCount(0);
  await expect(page.getByLabel("目标价格", { exact: true })).toHaveValue("我的修改");
  await shoot(page, "08-record-deleted", conflict);
});

test("删除记录：按删除后果选正文，手动改过时加提醒并写“仍然删除”", async ({ page }) => {
  let current = lead({
    draft: draft("d0000000-0000-4000-8000-000000000001", 2),
    messages: [
      message(1, "汉堡的进口商，要硅胶折叠收纳盒三种颜色。", "processed", "rebuild"),
      message(2, "补充：每色 2000 个，目标价 1.8 欧。", "processed", "rebuild"),
    ],
  });
  const deleted: string[] = [];
  await stub(page, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.startsWith("/lead-messages/") && method === "DELETE") {
      deleted.push(p);
      current = lead({
        draft: null,
        messages: [message(1, current.messages[0].content, "processing", "discard")],
        processing: { ...idle(), state: "processing", count: 1, has_pending_draft: false },
      });
      return route.fulfill({ status: 204, body: "" });
    }
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  await page.getByRole("button", { name: "删除第 2 条记录" }).click();
  const sheet = page.getByRole("dialog", { name: "删除第 2 条记录？" });
  await expect(sheet).toContainText("待确认的资料会按剩下的记录重新整理一遍。");
  await expect(sheet).toContainText("手动改过的内容会丢掉");
  await expect(sheet.getByRole("button", { name: "关闭" })).toBeFocused();
  await shoot(page, "12-delete-rebuild-edited");
  await sheet.getByRole("button", { name: "仍然删除" }).click();
  await expect(sheet).toBeHidden();
  const toast = page.getByRole("status").filter({ hasText: "已删除第 2 条记录" });
  await expect(toast).toBeVisible();
  // 提示条浮在视口底部，不占文档流（Designer 复核第 1 处）。
  const box = await toast.boundingBox();
  const viewport = page.viewportSize()!;
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height - 15);
  expect(box!.y).toBeGreaterThan(viewport.height / 2);
  // PO 决定：删除成功后焦点落到“交流原文”标题。
  await expect(page.getByRole("heading", { name: "交流原文" })).toBeFocused();
  await shoot(page, "17-deleted-toast");
  await expect(page.getByRole("status").filter({ hasText: "正在整理 1 条记录" })).toBeVisible();
  expect(deleted).toEqual(["/lead-messages/m0000000-0000-4000-8000-000000000002"]);
});

test("客户列表：标签放在“录入人 · 时间”那一行右端，一行只一个标签", async ({ page }) => {
  const row = (
    n: number,
    company: string,
    state: string,
    recorder: string,
    corrected: boolean,
  ) => ({
    id: `10000000-0000-4000-8000-00000000000${n}`,
    exhibition_id: FAIR,
    conversation_id: `c0000000-0000-4000-8000-00000000000${n}`,
    version: 0,
    confirmed_data: { ...FIELDS, company },
    has_draft: false,
    processing_state: state,
    recorder_name: recorder,
    first_captured_at: `2026-03-12T0${n}:14:00Z`,
    first_captured_at_corrected: corrected,
  });
  await stub(page, (route, _method, p) => {
    if (p === `/exhibitions/${FAIR}/leads`)
      return json(route, {
        items: [
          row(1, "Nordlicht GmbH", "processing", "王小雨", false),
          // 记录被校正过，但有“整理失败”时这一行不显示“时间已校正”（样稿 19-09）。
          row(2, "Hemma AB", "failed", "李强", true),
          row(3, "Kurashi KK", "idle", "zhang.wei.expo.team.longname", true),
          row(4, "Casa Brisa SL", "failed", "zhang.wei.expo.team.longname", false),
          // 还没有记录：只写录入人（states.md §4.1）。
          { ...row(5, "Lumen Oy", "idle", "陈一", false), first_captured_at: null },
        ],
        next_offset: null,
        exhibition_timezone: "Europe/Berlin",
        counts: { pending: 0 },
        filter: "all",
        q: null,
      });
    if (p === `/exhibitions/${FAIR}/export/summary`)
      return json(route, { exportable: 5, unconfirmed: 0 });
    return false;
  });
  await page.goto("/leads");
  const list = page.getByRole("region", { name: "客户列表" });
  const lines = list.getByTestId("recorder-line");
  await expect(lines).toHaveCount(5);
  // 读屏读到的文字：去掉 aria-hidden 的部分（可见的“·”），空白合并（states.md §4.2 E）。
  const spoken = () =>
    lines.evaluateAll((nodes) =>
      nodes.map((node) => {
        const copy = node.cloneNode(true) as HTMLElement;
        copy.querySelectorAll("[aria-hidden='true']").forEach((hidden) => hidden.remove());
        return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
      }),
    );
  await expect
    .poll(spoken)
    .toEqual([
      "录入人 王小雨，记录时间 03-12 02:14，整理中",
      "录入人 李强，记录时间 03-12 03:14，整理失败",
      "录入人 zhang.wei.expo.team.longname，记录时间 03-12 04:14，时间已校正",
      "录入人 zhang.wei.expo.team.longname，记录时间 03-12 05:14，整理失败",
      "录入人 陈一",
    ]);
  // 看得见的文字（去掉只给读屏的部分）仍是“王小雨 · 03-12 02:14”。
  const visible = await lines.nth(0).evaluate((node) => {
    const copy = node.cloneNode(true) as HTMLElement;
    copy.querySelectorAll(".sr-only").forEach((hidden) => hidden.remove());
    return (copy.textContent ?? "").replace(/\s+/g, " ").trim();
  });
  expect(visible).toBe("王小雨 · 03-12 02:14整理中");
  await expect(list.getByText("时间已校正")).toHaveCount(1);
  await expect(list.getByText("整理中")).toHaveCount(1);
  await expect(list.getByText("整理失败")).toHaveCount(2);
  await noHorizontalOverflow(page);
  await shoot(page, "09-list", list);
});

test("重新整理没有明确结果：按原因选原因句；读状态也失败时说没能确认", async ({ page }) => {
  const failed = lead({
    messages: [message(1, "原文", "failed")],
    processing: { ...idle(), state: "failed", count: 1, failure_kind: "temporary" },
  });
  let reads = 0;
  let failReads = false;
  await stub(page, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) {
      reads++;
      if (failReads) return route.abort("failed");
      return json(route, failed);
    }
    if (p === `/leads/${LEAD_ID}/process` && method === "POST")
      return json(route, { error: { code: "INTERNAL_ERROR", message: "x", retryable: true } }, 503);
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  const banner = page.getByRole("alert").filter({ hasText: "有 1 条记录整理失败" });
  await page.getByRole("button", { name: "重新整理" }).click();
  await expect(banner).toContainText("没能开始整理。服务暂时不可用，请稍后再试。");
  failReads = true;
  await page.getByRole("button", { name: "重新整理" }).click();
  await expect(banner).toContainText("没能确认有没有开始整理。服务暂时不可用，请稍后再试。");
  expect(reads).toBeGreaterThan(1);
});

test("删除没有明确结果：重新读取后记录还在 → 再删除一次；读取也失败 → 重新确认", async ({
  page,
}) => {
  const current = lead({
    messages: [
      message(1, "汉堡的进口商。", "processed", "none"),
      message(2, "补充。", "processed"),
    ],
  });
  let deletes = 0;
  let failReads = false;
  await stub(page, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) {
      if (failReads) return route.abort("failed");
      return json(route, current);
    }
    if (p.startsWith("/lead-messages/") && method === "DELETE") {
      deletes++;
      return json(route, { error: { code: "INTERNAL_ERROR", message: "x", retryable: true } }, 503);
    }
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  await page.getByRole("button", { name: "删除第 2 条记录" }).click();
  const sheet = page.getByRole("dialog", { name: "删除第 2 条记录？" });
  await sheet.getByRole("button", { name: "删除这条记录" }).click();
  await expect(sheet.getByRole("alert")).toHaveText("没有删除成功这条记录还在，请再删除一次。");
  await expect(sheet.getByRole("button", { name: "先不删除" })).toBeVisible();
  await shoot(page, "18-delete-still-there");
  failReads = true;
  await sheet.getByRole("button", { name: "再删除一次" }).click();
  await expect(sheet.getByRole("alert")).toHaveText(
    "没能确认是否删除成功连接不上，请检查网络后重新确认。",
  );
  await expect(sheet.getByRole("button", { name: "先不删除" })).toHaveCount(0);
  await shoot(page, "19-delete-unknown");
  failReads = false;
  await sheet.getByRole("button", { name: "重新确认" }).click();
  await expect(sheet.getByRole("alert")).toHaveText("没有删除成功这条记录还在，请再删除一次。");
  expect(deletes).toBe(2); // “重新确认”只重新读取，不再发删除。
});

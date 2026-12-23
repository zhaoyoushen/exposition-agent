import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { NOT_MULTIPLE_NOTE } from "../src/components/leads/multi-customer-block";
import { FAIR, apiError, json, noHorizontalOverflow, shoot, stub } from "./support/shell-stub";

/*
 * EA-18 + EA-12 核对确认页（states.md §3、§3.1，样稿 04、10、23）：替身后端，由 playwright.shell.config.ts 运行。
 * 验证“服务器给什么，界面怎么显示、发什么请求”；服务器行为见 backend/tests/test_draft_review.py。
 * SCREENSHOTS=1 时把 360×640、390×844 截图写到 docs/ux/screenshots/ea-18-review/。数据都是虚构的。
 */

const LEAD_ID = "1ead0000-0000-4000-8000-000000000018";
const DRAFT_ID = "d0000000-0000-4000-8000-000000000018";
const PROMPT_ID = "5b1e0000-0000-4000-8000-000000000001";
const DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-18-review");

const FIELDS = {
  company: "Nordlicht Haushalt GmbH",
  contact_name: "Lena Vogt",
  country: "Germany",
  city: "Bremen",
  contact_details: "lena.vogt@example.com · +49 421 000 0000",
  business_type: "进口批发",
  product: "硅胶折叠收纳盒",
  requirements: "3 种颜色，外箱印客户 logo",
  quantity: "每色 2000 个",
  moq: null,
  target_price: "EUR 1.80 / 个",
  delivery_requirement: "6 月底前到汉堡港",
  next_action: "发报价和样品照片",
  owner_name: null,
  follow_up_date: "2026-03-17",
  follow_up_date_raw: "下周二",
  notes: null,
};

function message(sequence: number, content: string, corrected = false) {
  return {
    id: `m0000000-0000-4000-8000-00000000001${sequence}`,
    client_message_id: `c0000000-0000-4000-8000-00000000001${sequence}`,
    content,
    recorded_at: `2026-03-12T09:1${sequence}:00Z`,
    captured_at: `2026-03-12T09:1${sequence}:00Z`,
    captured_at_corrected: corrected,
    created_by_name: "王小雨",
    sequence,
    can_delete: true,
    processing_state: "processed",
    delete_effect: "rebuild",
  };
}

const MESSAGES = [
  message(1, "德国汉堡的 Nordlicht 公司，Lena，做进口批发，要硅胶折叠收纳盒三种颜色。"),
  message(2, "补充：每色 2000 个，目标价 1.8 欧，下周二联系。"),
];

type Draft = Record<string, unknown>;

function draft(overrides: Draft = {}): Draft {
  return {
    id: DRAFT_ID,
    revision: 1,
    base_version: 0,
    status: "pending",
    candidate_data: { ...FIELDS },
    ai_candidate_data: { ...FIELDS, requirements: "3 种颜色" },
    included_message_ids: MESSAGES.map((m) => m.id),
    can_edit: true,
    can_confirm: true,
    confirmer_name: "王小雨",
    updated_by_name: null,
    updated_at: null,
    split_prompt: null,
    ...overrides,
  };
}

function lead(overrides: Record<string, unknown> = {}) {
  return {
    id: LEAD_ID,
    exhibition_id: FAIR,
    exhibition_name: "法兰克福春季家居展",
    exhibition_timezone: "Europe/Berlin",
    conversation_id: "c0000000-0000-4000-8000-0000000000bb",
    version: 0,
    confirmed_data: null,
    recorder_name: "王小雨",
    first_captured_at: "2026-03-12T09:14:00Z",
    draft: draft(),
    older_messages_before: null,
    messages: MESSAGES,
    processing: {
      state: "idle",
      count: 0,
      run_id: null,
      error_code: null,
      failure_kind: null,
      has_pending_draft: true,
    },
    ...overrides,
  };
}

function prompt(overrides: Record<string, unknown> = {}) {
  return {
    id: PROMPT_ID,
    kind: "record",
    mentions: [
      { name: "Anna Nowak", detail: "波兰 · 家居网店" },
      { name: "Piotr", detail: "超市采购" },
    ],
    customer_count: 2,
    record_count: 1,
    copy_count: 2,
    can_decide: true,
    can_split: true,
    deletes_customer: false,
    other_recorder_names: [],
    decider_name: "王小雨",
    ...overrides,
  };
}

const MULTI_FIELDS = {
  ...FIELDS,
  company: null,
  contact_name: "Anna Nowak",
  country: "Poland",
  city: null,
  contact_details: null,
};

function multiLead(promptOverrides: Record<string, unknown> = {}, draftOverrides: Draft = {}) {
  return lead({
    messages: [message(1, "Anna Nowak 要麻布袋；旁边的 Piotr 是另一家超市的采购，问的是纸袋。")],
    draft: draft({
      candidate_data: MULTI_FIELDS,
      ai_candidate_data: MULTI_FIELDS,
      included_message_ids: [message(1, "").id],
      split_prompt: prompt(promptOverrides),
      ...draftOverrides,
    }),
  });
}

async function open(page: Page, body: unknown, extra?: Parameters<typeof stub>[1]) {
  await stub(page, async (route, method, p) => {
    if (extra && (await extra(route, method, p)) !== false) return;
    if (p === `/leads/${LEAD_ID}`) return json(route, body);
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toBeVisible();
}

// 中文环境：日期框按 zh-CN 显示（2026/03/17），截图和用户看到的一样（Designer 2026-12-23）。
// 原生日期框的显示格式跟浏览器界面语言走，不跟 locale 走，所以同时用 --lang 启动浏览器。
test.use({
  viewport: { width: 390, height: 844 },
  locale: "zh-CN",
  launchOptions: { args: ["--lang=zh-CN"] },
});

test("核对页：返回条“待确认”、三组字段、原话和“记录时间已校正”、“没提到的”、只标“你改过”", async ({
  page,
}) => {
  await open(page, lead({ messages: [MESSAGES[0], message(2, MESSAGES[1].content, true)] }));
  await expect(page.getByRole("banner").getByText("待确认")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Lena Vogt");
  await expect(page.getByText("以下由 AI 整理，请逐项看一遍。")).toBeVisible();
  for (const name of ["客户是谁", "要什么", "下一步", "没提到的"])
    await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  // 国家、城市各一行；只有改过的字段标“你改过”。
  await expect(page.getByLabel("国家", { exact: true })).toHaveValue("Germany");
  await expect(page.getByLabel("城市", { exact: true })).toHaveValue("Bremen");
  await expect(page.getByText("· 你改过")).toHaveCount(1);
  await expect(page.getByText("原话：“下周二”")).toBeVisible();
  await expect(page.getByText("记录时间已校正，请核对这个日期。")).toBeVisible();
  // 空字段收起：起订量、负责人、备注。
  const empty = page.getByRole("region", { name: "没提到的" });
  await expect(empty).toContainText("起订量、负责人、备注");
  await expect(page.getByLabel("备注", { exact: true })).toHaveCount(0);
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "01-review");
  await empty.getByRole("button", { name: "填写" }).click();
  await expect(page.getByLabel("起订量", { exact: true })).toBeFocused();
  await shoot(page, DIR, "02-empty-expanded", page.getByLabel("起订量", { exact: true }));
});

test("原话有值、跟进日期为空：日期行不收起，占位“选一个日期”；没有校正提示", async ({ page }) => {
  await open(
    page,
    lead({
      messages: [message(1, MESSAGES[0].content, true)],
      draft: draft({ candidate_data: { ...FIELDS, follow_up_date: null } }),
    }),
  );
  await expect(page.getByLabel("跟进日期", { exact: true })).toHaveValue("");
  await expect(page.getByText("选一个日期")).toBeVisible();
  await expect(page.getByText("原话：“下周二”")).toBeVisible();
  await expect(page.getByText("记录时间已校正，请核对这个日期。")).toHaveCount(0);
  await shoot(page, DIR, "03-date-empty-raw", page.getByLabel("跟进日期", { exact: true }));
});

test("多位客户：没选就确认 → 红字、焦点到提示标题、不发确认请求；选“不是”后提示条并可确认", async ({
  page,
}) => {
  let current = multiLead();
  const calls: string[] = [];
  await open(page, current, (route, method, p) => {
    if (method !== "GET") calls.push(`${method} ${p}`);
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p === `/split-prompts/${PROMPT_ID}/decision`) {
      current = lead({ ...multiLead(), draft: { ...multiLead().draft, split_prompt: null } });
      return json(route, { draft: current.draft });
    }
    return false;
  });
  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(block).toContainText("Anna Nowak");
  await expect(block).toContainText("超市采购");
  await expect(block.getByRole("button", { name: "拆成 2 条，我来分文字" })).toBeVisible();
  await shoot(page, DIR, "04-multi", block);
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(block.getByRole("alert")).toHaveText("请先选一个，再确认。");
  await expect(page.getByRole("heading", { name: "这段记录里好像有 2 位客户" })).toBeFocused();
  expect(calls).toEqual([]);
  await shoot(page, DIR, "05-multi-undecided", block);
  await block.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  await expect(page.getByText("已记下：只有 1 位客户。")).toBeVisible();
  await expect(block).toHaveCount(0);
  expect(calls).toEqual([`POST /split-prompts/${PROMPT_ID}/decision`]);
});

test("多位客户的三种看法：补充引起、只能选“不是”、只读查看者", async ({ page }) => {
  await open(page, multiLead({ kind: "supplement" }));
  await expect(page.getByRole("heading", { name: "这条补充里好像提到了另一位客户" })).toBeVisible();
  await shoot(
    page,
    DIR,
    "06-multi-supplement",
    page.getByRole("heading", { name: "这条补充里好像提到了另一位客户" }),
  );

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await open(page, multiLead({ can_split: false }));
  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(block).toContainText("这里面有同事录的记录，要拆分请找管理员。");
  await expect(block.getByRole("button")).toHaveCount(1);
  await shoot(page, DIR, "07-multi-decide-only", block);

  await page.unrouteAll({ behavior: "ignoreErrors" });
  await open(
    page,
    multiLead(
      { can_decide: false, can_split: false, decider_name: "李强" },
      { can_edit: false, can_confirm: false, confirmer_name: "李强" },
    ),
  );
  const readOnly = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(readOnly).toContainText("要由 李强 或管理员处理。");
  await expect(readOnly.getByRole("button")).toHaveCount(0);
  await expect(readOnly).not.toContainText(NOT_MULTIPLE_NOTE);
  await expect(page.getByText("这份草稿由 李强 整理，只有 李强 或管理员可以确认。")).toBeVisible();
  await expect(page.getByRole("button", { name: "确认客户资料" })).toHaveCount(0);
  await shoot(page, DIR, "08-multi-read-only", readOnly);
});

test("拆分确认面板：别人录的、客户会一起删除、手动改过；拆分成功到待处理，提示条不自动消失", async ({
  page,
}) => {
  const current = multiLead(
    { other_recorder_names: ["王小雨"], deletes_customer: true },
    { revision: 2 },
  );
  const splits: unknown[] = [];
  await open(page, current, async (route, method, p) => {
    if (p === `/split-prompts/${PROMPT_ID}/split`) {
      splits.push(route.request().postDataJSON());
      return json(route, {
        copies: [{ id: "a" }, { id: "b" }],
        lead_deleted: true,
        holder_name: "陈一",
      });
    }
    return false;
  });
  await page.getByRole("button", { name: "拆成 2 条，我来分文字" }).click();
  const sheet = page.getByRole("dialog", { name: "拆成 2 条？" });
  await expect(sheet).toContainText("复制成 2 条放进你的待处理");
  await expect(sheet).toContainText("拆开后录入人会显示成你，不再是 王小雨。");
  await expect(sheet).toContainText("这位客户没有别的记录，会一起删除。");
  await expect(sheet).toContainText("手动改过的内容会丢掉");
  await expect(sheet.getByRole("button", { name: "关闭" })).toBeFocused();
  await shoot(page, DIR, "09-split-confirm");
  await sheet.getByRole("button", { name: "拆成 2 条", exact: true }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  const notice = page.getByRole("status").filter({ hasText: "已拆成 2 条。" });
  await expect(notice).toBeVisible();
  await page.clock.runFor(5000);
  await expect(notice).toBeVisible();
  await shoot(page, DIR, "10-split-done");
  await notice.getByRole("button", { name: "知道了" }).click();
  await expect(notice).toHaveCount(0);
  expect(splits).toHaveLength(1);
});

test("拆分没有明确结果：按编号查询；没处理 → 再拆一次（同一个编号）；查询也失败 → 重新确认", async ({
  page,
}) => {
  const ids: string[] = [];
  let receipts: "missing" | "fail" = "missing";
  await open(page, multiLead(), async (route, method, p) => {
    if (p === `/split-prompts/${PROMPT_ID}/split`) {
      ids.push(route.request().postDataJSON().request_id);
      return route.abort("connectionfailed");
    }
    if (p === "/sync/receipts") {
      if (receipts === "fail") return route.abort("connectionfailed");
      return json(route, { accepted: [] });
    }
    return false;
  });
  await page.getByRole("button", { name: "拆成 2 条，我来分文字" }).click();
  const sheet = page.getByRole("dialog", { name: "拆成 2 条？" });
  await sheet.getByRole("button", { name: "拆成 2 条", exact: true }).click();
  await expect(sheet.getByText("没有拆分成功")).toBeVisible();
  await expect(sheet.getByRole("button", { name: "再拆一次" })).toBeVisible();
  await shoot(page, DIR, "11-split-not-done");
  receipts = "fail";
  await sheet.getByRole("button", { name: "再拆一次" }).click();
  await expect(sheet.getByText("没能确认是否拆分成功")).toBeVisible();
  await expect(sheet).toContainText("连接不上，请检查网络后重新确认。");
  await expect(sheet.getByRole("button", { name: "重新确认" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "先不拆" })).toHaveCount(0);
  await shoot(page, DIR, "12-split-unknown");
  expect(new Set(ids).size).toBe(1);
});

test("版本冲突：被别人改过（等 5 项）和已被别人确认", async ({ page }) => {
  let current = lead();
  let reason = "DRAFT_EDITED";
  await open(page, current, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      current = lead({
        draft: draft({
          revision: 2,
          candidate_data: {
            ...FIELDS,
            quantity: "每色 3000 个",
            follow_up_date: "2026-03-18",
            moq: "500",
            notes: "要先看样品",
            city: "Hamburg",
          },
        }),
      });
      return apiError(route, 409, "DRAFT_STATE_CHANGED", "这份资料刚被别人改过。", {
        reason,
        by_name: "陈一",
        at: "2026-03-12T09:32:00Z",
        by_me: false,
      });
    }
    return false;
  });
  await page.getByLabel("产品", { exact: true }).fill("硅胶折叠收纳盒（大号）");
  await page.getByRole("button", { name: "存草稿" }).click();
  const sheet = page.getByRole("dialog", { name: "这份资料刚被别人改过" });
  await expect(sheet).toContainText("陈一 在 10:32 改了“城市”“数量”等 5 项。");
  await expect(sheet).toContainText("你的修改存不进去了，要在最新的资料上重新改。");
  await shoot(page, DIR, "13-conflict-edited");
  await sheet.getByRole("button", { name: "先回去看看我改了什么" }).click();
  await expect(page.getByLabel("产品", { exact: true })).toHaveValue("硅胶折叠收纳盒（大号）");
  await page.getByRole("button", { name: "存草稿" }).click();
  await sheet.getByRole("button", { name: "放弃我的修改，用最新的" }).click();
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toBeFocused();

  reason = "LEAD_CONFIRMED";
  await page.getByLabel("产品", { exact: true }).fill("别的产品");
  await page.getByRole("button", { name: "存草稿" }).click();
  const confirmed = page.getByRole("dialog", { name: "这位客户已经被确认了" });
  await expect(confirmed).toContainText("陈一 在 10:32 确认了这位客户。");
  await expect(confirmed.getByRole("button")).toHaveCount(1);
  await shoot(page, DIR, "14-conflict-confirmed");
});

test("DRAFT_SUPERSEDED：操作栏里按钮上方的红字带谁和何时，本人引起时不带", async ({ page }) => {
  let byMe = false;
  await open(page, lead(), (route, method, p) => {
    if (p.startsWith("/lead-drafts/") && method === "PATCH")
      return apiError(route, 409, "DRAFT_STATE_CHANGED", "有新的整理结果。", {
        reason: "DRAFT_SUPERSEDED",
        by_name: "王小雨",
        at: "2026-03-12T09:32:00Z",
        by_me: byMe,
      });
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 2500 个");
  await page.getByRole("button", { name: "存草稿" }).click();
  const bar = page.getByRole("region", { name: "确认操作" });
  await expect(bar.getByRole("alert")).toHaveText(
    /这次没有保存。有新的整理结果（王小雨，10:32），你正在改的是旧的一份。/,
  );
  await expect(bar.getByRole("button", { name: "放弃我的修改，载入新结果" })).toBeVisible();
  await shoot(page, DIR, "15-superseded");
  byMe = true;
  await page.getByRole("button", { name: "存草稿" }).click();
  await expect(bar.getByRole("alert")).toContainText(
    "这次没有保存。有新的整理结果，你正在改的是旧的一份。",
  );
});

test("字数超限：不发请求、焦点到超限字段；离开时提示，有超限时没有“存草稿再离开”", async ({
  page,
}) => {
  const calls: string[] = [];
  await open(page, lead(), (route, method, p) => {
    if (method !== "GET") calls.push(p);
    return false;
  });
  await page.getByLabel("产品", { exact: true }).fill(`${"长".repeat(2003)}`);
  await expect(
    page.getByText("这一项超出上限 3 字。请删掉重复内容，或把细节放到“备注”。"),
  ).toBeVisible();
  await page.getByLabel("数量", { exact: true }).focus();
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page.getByLabel("产品", { exact: true })).toBeFocused();
  expect(calls).toEqual([]);
  await shoot(page, DIR, "16-over-limit", page.getByLabel("产品", { exact: true }));
  await page.getByRole("link", { name: "客户列表" }).click();
  const sheet = page.getByRole("dialog", { name: "改了 1 处，还没保存" });
  await expect(sheet).toContainText(
    "有 1 项超出字数上限，删到上限内才能存草稿。离开后这 1 处修改会丢掉。",
  );
  await expect(sheet.getByRole("button", { name: "存草稿再离开" })).toHaveCount(0);
  await shoot(page, DIR, "17-leave-over-limit");
  await sheet.getByRole("button", { name: "回去删减" }).click();
  await expect(page.getByLabel("产品", { exact: true })).toBeFocused();
  await page.getByLabel("产品", { exact: true }).fill("大号收纳盒");
  await page.getByRole("link", { name: "客户列表" }).click();
  const leave = page.getByRole("dialog", { name: "改了 1 处，还没保存" });
  await expect(leave.getByRole("button", { name: "存草稿再离开" })).toBeVisible();
  await shoot(page, DIR, "18-leave");
  await leave.getByRole("button", { name: "留在这里" }).click();
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD_ID}$`));
});

test("存草稿没有明确结果：查询编号时按钮写“正在确认…”，第一次请求时写“正在保存…”", async ({
  page,
}) => {
  let releaseSave: () => void = () => undefined;
  let releaseQuery: () => void = () => undefined;
  await open(page, lead(), async (route, method, p) => {
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      await new Promise<void>((resolve) => (releaseSave = resolve));
      return route.abort("connectionfailed");
    }
    if (p === "/sync/receipts") {
      await new Promise<void>((resolve) => (releaseQuery = resolve));
      return json(route, { accepted: [] });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 2500 个");
  await page.getByRole("button", { name: "存草稿" }).click();
  const bar = page.getByRole("region", { name: "确认操作" });
  await expect(bar.getByRole("button", { name: "正在保存…" })).toBeVisible();
  releaseSave();
  await expect(bar.getByRole("button", { name: "正在确认…" }).first()).toBeVisible();
  releaseQuery();
  await expect(page.getByText("没存成功，请再试一次。")).toBeVisible();
});

test("确认：改过时先存再确认；确认没处理 → 横幅；查询也失败 → “重新核对”，存草稿禁用；成功到待处理", async ({
  page,
}) => {
  const calls: string[] = [];
  let confirm: "fail" | "ok" = "fail";
  let receipts: "missing" | "fail" = "missing";
  await open(page, lead(), async (route, method, p) => {
    if (method !== "GET") calls.push(`${method} ${p}`);
    if (p.startsWith("/lead-drafts/") && method === "PATCH")
      return json(route, draft({ revision: 2 }));
    if (p.endsWith("/confirm")) {
      if (confirm === "fail") return route.abort("connectionfailed");
      return json(route, lead({ version: 1, confirmed_data: FIELDS, draft: null }));
    }
    if (p === "/sync/receipts") {
      if (receipts === "fail") return route.abort("timedout");
      return json(route, { accepted: [] });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 2500 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page.getByText("没确认成功，请再试一次。")).toBeVisible();
  expect(calls.slice(0, 2)).toEqual([
    `PATCH /lead-drafts/${DRAFT_ID}`,
    `POST /lead-drafts/${DRAFT_ID}/confirm`,
  ]);
  await shoot(page, DIR, "19-confirm-not-done", page.getByText("没确认成功，请再试一次。"));
  receipts = "fail";
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page.getByText("不确定客户资料有没有确认成功")).toBeVisible();
  await expect(page.getByRole("button", { name: "重新核对" })).toBeVisible();
  await expect(page.getByRole("button", { name: "存草稿" })).toBeDisabled();
  await shoot(page, DIR, "20-confirm-unknown", page.getByText("不确定客户资料有没有确认成功"));
  receipts = "missing";
  confirm = "ok";
  await page.getByRole("button", { name: "重新核对" }).click();
  await expect(page.getByText("没确认成功，请再试一次。")).toBeVisible();
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(
    page.getByRole("status").filter({ hasText: "已确认。会出现在导出的 Excel 里。" }),
  ).toBeVisible();
});

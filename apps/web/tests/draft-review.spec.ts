import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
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

/** 名单（ul）在附加句所在的段落之前，并且附加句不和“AI 识别到：”在同一段。 */
function namesBeforeSentence(block: Locator, sentence: string) {
  return block.evaluate((el, text) => {
    const list = el.querySelector("ul");
    const line = [...el.querySelectorAll("p")].find((p) => p.textContent?.includes(text));
    if (!list || !line || line.textContent?.includes("AI 识别到")) return false;
    return Boolean(list.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING);
  }, sentence);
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
  // 附加句在名单后面单独一行（样稿 23-04）。
  expect(await namesBeforeSentence(block, "这里面有同事录的记录")).toBe(true);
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
  expect(await namesBeforeSentence(readOnly, "要由 李强")).toBe(true);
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

// ---- Designer 验收（29699a5）必须改的几条 ----

const CONFLICT_AT = "2026-03-12T09:32:00Z";

function conflict(reason: string, byName = "陈一") {
  return { reason, by_name: byName, at: CONFLICT_AT, by_me: false };
}

test("没改字段就确认、已被别人确认：面板留着，表单不换，按按钮后才看已确认的资料", async ({
  page,
}) => {
  let current: unknown = lead();
  await open(page, current, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.endsWith("/confirm")) {
      current = lead({
        version: 1,
        confirmed_data: FIELDS,
        confirmed_by_name: "陈一",
        confirmed_at: CONFLICT_AT,
        draft: null,
      });
      return apiError(route, 409, "DRAFT_STATE_CHANGED", "已确认", conflict("LEAD_CONFIRMED"));
    }
    return false;
  });
  await page.getByRole("button", { name: "确认客户资料" }).click();
  const sheet = page.getByRole("dialog", { name: "这位客户已经被确认了" });
  await expect(sheet).toContainText("陈一 在 10:32 确认了这位客户。");
  // 重新读取完成之后面板仍在，背后仍是核对页（不是“已确认资料”）。
  await page.waitForTimeout(1500);
  await expect(sheet).toBeVisible();
  await expect(page.getByRole("heading", { name: "已确认资料" })).toHaveCount(0);
  await shoot(page, DIR, "21-clean-confirmed");
  await sheet.getByRole("button", { name: "放弃我的修改，看已确认的资料" }).click();
  await expect(page.getByRole("heading", { name: "已确认资料" })).toBeVisible();
});

test("没改字段就确认、有新的整理结果：表单不换，操作栏那一行带谁和何时，按按钮才载入", async ({
  page,
}) => {
  let current = lead();
  const confirms: number[] = [];
  await open(page, current, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.endsWith("/confirm")) {
      confirms.push(1);
      current = lead({
        draft: draft({
          id: "d0000000-0000-4000-8000-000000000019",
          candidate_data: { ...FIELDS, quantity: "每色 3000 个" },
        }),
      });
      return apiError(
        route,
        409,
        "DRAFT_STATE_CHANGED",
        "有新结果",
        conflict("DRAFT_SUPERSEDED", "王小雨"),
      );
    }
    return false;
  });
  await page.getByRole("button", { name: "确认客户资料" }).click();
  const bar = page.getByRole("region", { name: "确认操作" });
  await expect(bar.getByRole("alert")).toContainText("有新的整理结果（王小雨，10:32）");
  await page.waitForTimeout(1500);
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 2000 个");
  await expect(page.getByText("你正在改的是旧的一份，保存不了。")).toBeVisible();
  await shoot(page, DIR, "22-clean-superseded");
  await bar.getByRole("button", { name: "放弃我的修改，载入新结果" }).click();
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");
  expect(confirms).toHaveLength(1);
});

test("没改字段就确认、被别人改过：面板列出改了哪几项，“先回去看看”时表单仍是原来的", async ({
  page,
}) => {
  let current = lead();
  await open(page, current, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.endsWith("/confirm")) {
      current = lead({
        draft: draft({
          revision: 2,
          candidate_data: { ...FIELDS, quantity: "每色 3000 个", follow_up_date: "2026-03-18" },
        }),
      });
      return apiError(route, 409, "DRAFT_STATE_CHANGED", "改过", conflict("DRAFT_EDITED"));
    }
    return false;
  });
  await page.getByRole("button", { name: "确认客户资料" }).click();
  const sheet = page.getByRole("dialog", { name: "这份资料刚被别人改过" });
  await expect(sheet).toContainText("陈一 在 10:32 改了“数量”和“跟进日期”。");
  await shoot(page, DIR, "23-clean-edited");
  await sheet.getByRole("button", { name: "先回去看看我改了什么" }).click();
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 2000 个");
});

test("服务器返回 SPLIT_UNDECIDED、页面上还没有提示块：重新读取，块出现、红字、焦点到标题", async ({
  page,
}) => {
  let current = lead();
  await open(page, current, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.endsWith("/confirm")) {
      current = multiLead();
      return apiError(route, 409, "SPLIT_UNDECIDED", "请先选择");
    }
    return false;
  });
  await page.getByRole("button", { name: "确认客户资料" }).click();
  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(block.getByRole("alert")).toHaveText("请先选一个，再确认。");
  await expect(page.getByRole("heading", { name: "这段记录里好像有 2 位客户" })).toBeFocused();
  await shoot(page, DIR, "24-split-undecided-server", block);
});

test("提交之后重新读取失败：结果照常显示，读取失败另给“再试一次”；存成功后再存不当成冲突", async ({
  page,
}) => {
  let reads = 0;
  let readFails = false;
  let receipts = false;
  const revisions: number[] = [];
  await open(page, lead(), async (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) {
      reads += 1;
      if (readFails && reads > 1) return route.abort("connectionfailed");
      return json(route, lead());
    }
    if (p.endsWith("/confirm")) return route.abort("connectionfailed");
    if (p === "/sync/receipts")
      return json(route, { accepted: receipts ? route.request().postDataJSON().client_ids : [] });
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      const body = route.request().postDataJSON();
      revisions.push(body.revision);
      return json(route, draft({ revision: body.revision + 1, candidate_data: body.fields }));
    }
    return false;
  });
  readFails = true;
  // 确认没有回应、查询说没处理、读取也失败：“没确认成功”，加上读取失败的一行和“再试一次”。
  await page.getByRole("button", { name: "确认客户资料" }).click();
  const bar = page.getByRole("region", { name: "确认操作" });
  await expect(bar).toContainText("没确认成功，请再试一次。");
  await expect(bar).toContainText("连接不上，请检查网络后再试一次。");
  await expect(bar.getByRole("button", { name: "再试一次" })).toBeVisible();
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 2000 个");
  await shoot(page, DIR, "25-read-fail-not-done");
  // 存草稿成功、读取失败：再存一次用存好的 revision（2），不弹“被别人改过”。
  await page.getByLabel("数量", { exact: true }).fill("每色 2500 个");
  await page.getByRole("button", { name: "存草稿" }).click();
  await expect(bar.getByRole("button", { name: "存草稿" })).toBeEnabled();
  await page.getByLabel("数量", { exact: true }).fill("每色 2600 个");
  await page.getByRole("button", { name: "存草稿" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => revisions).toEqual([1, 2]);
  // 确认没有回应、查询说已处理、读取失败：照样回到待处理并提示。
  receipts = true;
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.getByRole("status").filter({ hasText: "已确认。" })).toBeVisible();
});

test("存草稿成功后马上接着改：之后回来的重新读取不覆盖输入", async ({ page }) => {
  let release: () => void = () => undefined;
  let reads = 0;
  let saved = false;
  await open(page, lead(), async (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) {
      if (saved) {
        reads += 1;
        await new Promise<void>((resolve) => (release = resolve));
      }
      return json(
        route,
        lead({
          draft: draft({ revision: 2, candidate_data: { ...FIELDS, quantity: "每色 2500 个" } }),
        }),
      );
    }
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      const body = route.request().postDataJSON();
      saved = true;
      return json(route, draft({ revision: 2, candidate_data: body.fields }));
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 2500 个");
  await page.getByRole("button", { name: "存草稿" }).click();
  await expect(page.getByRole("button", { name: "存草稿" })).toBeEnabled();
  await page.getByLabel("产品", { exact: true }).fill("存完之后马上改的内容");
  await expect.poll(() => reads).toBe(1);
  release();
  await page.waitForTimeout(500);
  await expect(page.getByLabel("产品", { exact: true })).toHaveValue("存完之后马上改的内容");
});

test("长内容：每个文字字段折行、高度跟着内容（包括换行），超过约 8 行在框里滚动", async ({
  page,
}) => {
  const longCompany = "Nordlicht Haushalt und Wohnaccessoires Import und Großhandel GmbH & Co. KG";
  const contact =
    "lena.vogt@nordlicht-haushalt.example.com · +49 421 000 0000 · WeChat lena_vogt_nordlicht";
  await open(
    page,
    lead({
      draft: draft({
        candidate_data: {
          ...FIELDS,
          company: longCompany,
          contact_details: contact,
          requirements: "第一行：三种颜色\n第二行：外箱印 logo\n第三行：每色单独装箱",
        },
      }),
    }),
  );
  for (const name of ["公司", "联系方式", "需求"]) {
    const field = page.getByLabel(name, { exact: true });
    // 内容全部可见：没有被截在框外（scrollHeight 不超过可见高度）。
    expect(await field.evaluate((el) => el.scrollHeight <= el.clientHeight + 1)).toBe(true);
  }
  const lines = await page
    .getByLabel("需求", { exact: true })
    .evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
  expect(lines).toBeGreaterThanOrEqual(2.9);
  await shoot(page, DIR, "26-long", page.getByLabel("联系方式", { exact: true }));
  await page
    .getByLabel("需求", { exact: true })
    .fill(Array.from({ length: 14 }, (_, i) => `第 ${i + 1} 行`).join("\n"));
  const capped = await page.getByLabel("需求", { exact: true }).evaluate((el) => ({
    scroll: el.scrollHeight > el.clientHeight,
    lines: el.clientHeight / parseFloat(getComputedStyle(el).lineHeight),
  }));
  expect(capped.scroll).toBe(true);
  expect(capped.lines).toBeLessThanOrEqual(8.5);
  await noHorizontalOverflow(page);
});

test("读取客户失败：原因句下面有“再试一次”，点了重新读取", async ({ page }) => {
  let fail = true;
  await stub(page, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return fail ? route.abort("timedout") : json(route, lead());
    return false;
  });
  await page.goto(`/leads/${LEAD_ID}`);
  const retry = page.getByRole("button", { name: "再试一次" });
  await expect(retry).toBeVisible({ timeout: 20_000 });
  await shoot(page, DIR, "27-load-failed");
  fail = false;
  await retry.click();
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toBeVisible();
});

/*
 * PO 验收（2026-12-24）：跟进日期为空时，记录上的“时间已校正”标签在核对页和客户详情页都照样显示；
 * 跟进日期下面的“记录时间已校正，请核对这个日期。”只在日期有值时出现。
 * 总体验收 1：“重新加载记录”的点击区域至少 44px 高，两个页面都量。
 */
const NO_DATE = { ...FIELDS, follow_up_date: null, follow_up_date_raw: null };
const CORRECTED_MESSAGES = [MESSAGES[0], message(2, MESSAGES[1].content, true)];

async function expectRecordMarkAndReloadTarget(page: Page) {
  const titles = page.getByTestId("record-title-line");
  await expect(titles).toHaveCount(2);
  await expect(titles.nth(0).getByText("时间已校正")).toHaveCount(0);
  await expect(titles.nth(1).getByText("时间已校正")).toBeVisible();
  await expect(page.getByText("记录时间已校正，请核对这个日期。")).toHaveCount(0);
  const reload = page.getByRole("button", { name: "重新加载记录" });
  await reload.scrollIntoViewIfNeeded();
  const box = await reload.boundingBox();
  expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
}

test("跟进日期为空：核对页记录上仍有“时间已校正”；“重新加载记录”至少 44px 高", async ({ page }) => {
  await open(
    page,
    lead({
      messages: CORRECTED_MESSAGES,
      draft: draft({ candidate_data: NO_DATE, ai_candidate_data: NO_DATE }),
    }),
  );
  // 日期和原话都空：跟进日期收进“没提到的”，记录上的标签不受影响。
  await expect(page.getByRole("region", { name: "没提到的" })).toContainText("跟进日期");
  await expectRecordMarkAndReloadTarget(page);
});

test("跟进日期为空：已确认客户详情页记录上仍有“时间已校正”；“重新加载记录”至少 44px 高", async ({
  page,
}) => {
  await stub(page, (route, _method, p) =>
    p === `/leads/${LEAD_ID}`
      ? json(
          route,
          lead({
            version: 1,
            confirmed_data: NO_DATE,
            draft: null,
            messages: CORRECTED_MESSAGES,
            processing: {
              state: "idle",
              count: 0,
              run_id: null,
              error_code: null,
              failure_kind: null,
              has_pending_draft: false,
            },
          }),
        )
      : false,
  );
  await page.goto(`/leads/${LEAD_ID}`);
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Lena Vogt");
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toHaveCount(0);
  await expectRecordMarkAndReloadTarget(page);
});

/*
 * 打开 v2 前必须修好的第 4 条（QA 最终报告 4aa7082）：多位客户提示块里的长名字在 360 宽下溢出
 * （40 个不带空格的拉丁字母、60 个带空格的、24 个汉字起，最多横向滚动 92px）。
 * 现在名字在块里折行，页面和块都不横向滚动；普通长度的名字和说明跟原来一样排在一行。
 */
const LONG_NAMES = [
  { name: "A".repeat(40), detail: "波兰 · 家居网店" },
  { name: Array.from({ length: 20 }, () => "Ab").join(" ") + " " + "Cd ".repeat(7), detail: null },
  { name: "王".repeat(24), detail: "超市采购" },
  { name: "W".repeat(100), detail: "德国 · 进口批发商，主要做硅胶厨房用品和收纳" },
  { name: "张".repeat(100), detail: null },
];

test("多位客户提示：长名字在块里折行，360、390 宽都没有横向滚动；普通名字仍和说明排在一行", async ({
  page,
}) => {
  await open(page, multiLead({ mentions: [...LONG_NAMES, ...prompt().mentions] }));
  const block = page.getByRole("region", { name: /这段记录里好像有 \d 位客户/ });
  await expect(block).toBeVisible();
  for (const viewport of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await noHorizontalOverflow(page);
    const fits = await block.evaluate((el) => {
      const outer = el.getBoundingClientRect();
      // 说明本来就会省略（truncate），只看它的框不超出块；名字和每一行还要没有被撑出的内容。
      const lines = [...el.querySelectorAll("li")];
      const names = lines.map((li) => li.firstElementChild as HTMLElement);
      return (
        el.scrollWidth <= el.clientWidth &&
        [...lines, ...names].every((item) => item.scrollWidth <= item.clientWidth + 0.5) &&
        [...el.querySelectorAll("li > span")].every(
          (item) => item.getBoundingClientRect().right <= outer.right + 0.5,
        )
      );
    });
    expect(fits).toBe(true);
    // 普通名字（Anna Nowak）只占一行，说明跟在同一行、看得见。
    const normal = block.getByRole("listitem").filter({ hasText: "Anna Nowak" });
    const [name, detail] = await normal
      .locator("span")
      .evaluateAll((spans) => spans.map((s) => s.getBoundingClientRect()));
    expect(name.height).toBeLessThanOrEqual(26);
    expect(detail.width).toBeGreaterThan(40);
    expect(Math.abs(detail.bottom - name.bottom)).toBeLessThan(4);
    // 名字很长时说明也看得到（至少 6em 宽，省略号）。
    const widths = await block
      .getByRole("listitem")
      .evaluateAll((items) =>
        items.map(
          (li) => (li.children[1] as HTMLElement | undefined)?.getBoundingClientRect().width,
        ),
      );
    for (const width of widths) if (width !== undefined) expect(width).toBeGreaterThan(60);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await shoot(page, DIR, "31-long-names", block);
});

/*
 * 打开 v2 前必须修好的第 5 条（Designer 2026-12-24）：两人同时处理同一条提示，后到的人按“拆成 N 条”
 * 或“不是，只有 1 位客户”，服务器回答 409 SPLIT_PROMPT_DECIDED。阻断面板“这条记录已经被拆分了”
 * （或“这条提示已经处理过了”），一个按钮“看最新的资料”，三种结果。“确认客户资料”到不了这里
 * （页面上有提示块时确认不发请求，见开发记录）。展会时区 Europe/Berlin，页面时间固定在 03-12。
 */
const NOW = new Date("2026-03-12T12:00:00Z");
const SAME_DAY = "2026-03-12T09:32:00Z"; // 柏林 10:32
const OTHER_DAY = "2026-03-11T09:32:00Z"; // 柏林 03-11 10:32

function decided(details: Record<string, unknown>) {
  return {
    decision: "split",
    by_name: "陈一",
    at: SAME_DAY,
    by_me: false,
    record_count: 1,
    ...details,
  };
}

type Answer = (route: Route) => Promise<void> | void;

/** 有提示块的核对页；拆分和选择都回答 409；“看最新的资料”的读取由 `reread` 决定。 */
async function openDecided(
  page: Page,
  details: Record<string, unknown>,
  reread: Answer,
  edited = false,
) {
  await page.clock.setFixedTime(NOW);
  // 服务器回答 409 之后的读取才是“看最新的资料”（页面加载时可能读两次）。
  let answered = false;
  await open(page, multiLead(), (route, method, p) => {
    if (p === `/leads/${LEAD_ID}` && answered) return reread(route);
    if (p === `/split-prompts/${PROMPT_ID}/split` || p === `/split-prompts/${PROMPT_ID}/decision`) {
      answered = true;
      return apiError(
        route,
        409,
        "SPLIT_PROMPT_DECIDED",
        "这条提示已经处理过了，请重新加载。",
        decided(details),
      );
    }
    return false;
  });
  if (edited) await page.getByLabel("国家", { exact: true }).fill("Germany");
}

async function pressSplit(page: Page) {
  await page.getByRole("button", { name: "拆成 2 条，我来分文字" }).click();
  await page
    .getByRole("dialog", { name: "拆成 2 条？" })
    .getByRole("button", { name: "拆成 2 条", exact: true })
    .click();
}

async function expectBlocking(page: Page, sheet: Locator, title: string) {
  await expect(page.getByRole("heading", { name: title })).toBeFocused();
  await expect(sheet.getByRole("button")).toHaveText(["看最新的资料"]); // 没有“关闭”“先不拆”
  await page.keyboard.press("Escape");
  await page.mouse.click(10, 10); // 遮罩
  await expect(sheet).toBeVisible();
}

const LATEST = () =>
  lead({
    draft: draft({
      candidate_data: MULTI_FIELDS,
      ai_candidate_data: MULTI_FIELDS,
      split_prompt: null,
    }),
  });

test("拆成 N 条、别人已拆分（谁、何时当天、条数都知道）：面板内容换掉，最后一句“你不用再拆。”；看最新的资料后提示块消失、焦点到页面标题", async ({
  page,
}) => {
  await openDecided(page, {}, (route) => json(route, LATEST()), true);
  await pressSplit(page);
  const sheet = page.getByRole("dialog", { name: "这条记录已经被拆分了" });
  // 有没保存的修改：“你不用再拆。”后面加一句（Designer 2026-12-24 修正）。
  await expect(sheet.locator("p").first()).toHaveText(
    "陈一 在 10:32 把它拆成了 2 条，放进了自己的待处理。你不用再拆。这一页上没保存的修改不会保留。",
  );
  await expect(sheet).not.toContainText("你的修改");
  await expect(sheet.getByText("手动改过的内容会丢掉")).toHaveCount(0); // 黄色提醒不再显示
  await expectBlocking(page, sheet, "这条记录已经被拆分了");
  await shoot(page, DIR, "32-decided-split-known");
  await sheet.getByRole("button", { name: "看最新的资料" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("region", { name: /这段记录里好像有/ })).toHaveCount(0);
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  // 这一页上改过的内容不保留：换成服务器的值。
  await expect(page.getByLabel("国家", { exact: true })).toHaveValue("Poland");
  // 没有提示条（“已记下”“已拆成”之类都不出现）。
  await expect(page.getByText(/已记下|已拆成|已经随拆分/)).toHaveCount(0);
});

test("不是，只有 1 位客户、别人已拆分（不知道谁、何时）：同样的面板，没有最后一句；读取 404 离开并提示", async ({
  page,
}) => {
  await openDecided(page, { by_name: null, at: null }, (route) =>
    apiError(route, 404, "NOT_FOUND", "请求的资源不存在。"),
  );
  await page.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  const sheet = page.getByRole("dialog", { name: "这条记录已经被拆分了" });
  await expect(sheet.locator("p").first()).toHaveText(
    "别人已经把它拆成了 2 条，放进了自己的待处理。",
  );
  await expectBlocking(page, sheet, "这条记录已经被拆分了");
  await shoot(page, DIR, "33-decided-not-multiple-unknown");
  await sheet.getByRole("button", { name: "看最新的资料" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByText("这位客户没有别的记录，已经随拆分一起删除。")).toBeVisible();
  await expect(page.getByText("请求的资源不存在。")).toHaveCount(0);
});

test("别人已拆分（不是当天）：读取失败时面板留着、红条写原因、按钮变“再试一次”；正在读取时宽度不变；再试成功后关闭", async ({
  page,
}) => {
  const answers: Answer[] = [
    (route) => route.abort("connectionfailed"),
    (route) => json(route, { error: { code: "UNAVAILABLE", message: "x", retryable: true } }, 503),
  ];
  let release: () => void = () => undefined;
  await openDecided(page, { at: OTHER_DAY }, async (route) => {
    const next = answers.shift();
    if (next) return next(route);
    await new Promise<void>((resolve) => (release = resolve));
    return json(route, LATEST());
  });
  await pressSplit(page);
  const sheet = page.getByRole("dialog", { name: "这条记录已经被拆分了" });
  // 没有修改：没有最后那句。
  await expect(sheet.locator("p").first()).toHaveText(
    "陈一 在 03-11 10:32 把它拆成了 2 条，放进了自己的待处理。你不用再拆。",
  );
  const button = sheet.getByRole("button");
  const width = (await button.boundingBox())!.width;

  await button.click();
  await expect(sheet.getByText("连接不上，请检查网络后再试一次。")).toBeVisible();
  await expect(button).toHaveText("再试一次");
  await expect(sheet).toContainText("陈一 在 03-11 10:32 把它拆成了 2 条");
  await shoot(page, DIR, "34-decided-read-failed");
  await button.click();
  await expect(sheet.getByText("服务暂时不可用，请稍后再试。")).toBeVisible();

  await button.click();
  await expect(button).toHaveText("正在读取…");
  expect((await button.boundingBox())!.width).toBe(width);
  await shoot(page, DIR, "35-decided-reading");
  release();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("别人已选“只有 1 位客户”、我再拆：标题“这条提示已经处理过了”，正文写谁、何时", async ({
  page,
}) => {
  await openDecided(page, { decision: "not_multiple", at: OTHER_DAY }, (route) =>
    json(route, LATEST()),
  );
  await pressSplit(page);
  const sheet = page.getByRole("dialog", { name: "这条提示已经处理过了" });
  await expect(sheet.locator("p").first()).toHaveText(
    "陈一 在 03-11 10:32 选了“只有 1 位客户”，这条记录没有拆分。",
  );
  await expectBlocking(page, sheet, "这条提示已经处理过了");
  await shoot(page, DIR, "36-decided-not-multiple");
});

test("不是，只有 1 位客户、有没保存的修改：正文最后加“这一页上没保存的修改不会保留。”", async ({
  page,
}) => {
  await openDecided(page, {}, (route) => json(route, LATEST()), true);
  await page.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  const sheet = page.getByRole("dialog", { name: "这条记录已经被拆分了" });
  await expect(sheet.locator("p").first()).toHaveText(
    "陈一 在 10:32 把它拆成了 2 条，放进了自己的待处理。这一页上没保存的修改不会保留。",
  );
  await shoot(page, DIR, "37-decided-not-multiple-unsaved");
});

/*
 * 面板打开之后，后台读取（同一位客户有记录在整理中时每 4 秒一次）发现提示没了、草稿也没了：
 * 面板不关、标题和正文不变，直到按“看最新的资料”（Designer 验收 7a71e41 第 2 条）。
 */
for (const entry of ["split", "not_multiple"] as const) {
  test(`后台读取拿掉提示和草稿时，面板内容不变（${entry === "split" ? "拆成 N 条" : "不是"}）`, async ({
    page,
  }) => {
    await page.clock.setFixedTime(NOW);
    const processing = {
      state: "processing",
      count: 1,
      run_id: null,
      error_code: null,
      failure_kind: null,
      has_pending_draft: true,
    };
    const first = { ...multiLead(), processing };
    let stage = 0; // 0：提示还在；1：提示没了；2：草稿也没了
    let reads = 0;
    await open(page, first, (route, method, p) => {
      if (p === `/leads/${LEAD_ID}`) {
        reads += 1;
        if (stage === 0) return json(route, first);
        if (stage === 1) return json(route, { ...LATEST(), processing });
        return json(route, { ...lead({ draft: null }), processing });
      }
      if (p === `/split-prompts/${PROMPT_ID}/split` || p === `/split-prompts/${PROMPT_ID}/decision`)
        return apiError(route, 409, "SPLIT_PROMPT_DECIDED", "已处理", decided({}));
      return false;
    });
    if (entry === "split") await pressSplit(page);
    else await page.getByRole("button", { name: "不是，只有 1 位客户" }).click();
    const sheet = page.getByRole("dialog", { name: "这条记录已经被拆分了" });
    const body =
      entry === "split"
        ? "陈一 在 10:32 把它拆成了 2 条，放进了自己的待处理。你不用再拆。"
        : "陈一 在 10:32 把它拆成了 2 条，放进了自己的待处理。";
    await expect(sheet.locator("p").first()).toHaveText(body);
    for (const next of [1, 2]) {
      stage = next;
      const before = reads;
      await expect.poll(() => reads, { timeout: 12_000 }).toBeGreaterThan(before);
      await page.waitForTimeout(300);
      await expect(sheet).toBeVisible();
      await expect(sheet.locator("p").first()).toHaveText(body);
      await expect(sheet.getByRole("button")).toHaveText(["看最新的资料"]);
    }
    await expect(page.getByText("别人已经把它拆开")).toHaveCount(0);
  });
}

/*
 * Designer 验收 7a71e41 第 1 条（回归）：改过字段再确认，存草稿成功、确认被 DRAFT_SUPERSEDED /
 * RECORD_DELETED / DRAFT_EDITED 拒绝。和 main 一样：第一次就显示冲突提示，修改算没保存，离开先问。
 */
async function openConflictAfterSave(page: Page, details: Record<string, unknown>) {
  await page.clock.setFixedTime(NOW);
  let current = lead();
  await open(page, current, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p === `/lead-drafts/${DRAFT_ID}` && method === "PATCH") {
      const body = route.request().postDataJSON();
      const saved = draft({ revision: body.revision + 1, candidate_data: body.fields });
      current = lead({ draft: saved });
      return json(route, saved);
    }
    if (p === `/lead-drafts/${DRAFT_ID}/confirm`) {
      if (details.reason === "RECORD_DELETED")
        current = lead({ draft: null, processing: { ...lead().processing, state: "processing" } });
      else if (details.reason === "DRAFT_SUPERSEDED")
        current = lead({
          draft: draft({ id: "d0000000-0000-4000-8000-000000000099", revision: 1 }),
        });
      return apiError(route, 409, "DRAFT_STATE_CHANGED", "x", {
        by_name: "陈一",
        at: SAME_DAY,
        by_me: false,
        ...details,
      });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
}

async function expectLeaveAsks(page: Page) {
  await page.getByRole("link", { name: "客户列表" }).click();
  await expect(page.getByRole("dialog", { name: "改了 1 处，还没保存" })).toBeVisible();
}

test("存成功后确认被 DRAFT_SUPERSEDED 拒绝：第一次就显示“有新的整理结果（陈一，10:32）”和按钮；离开先问", async ({
  page,
}) => {
  await openConflictAfterSave(page, { reason: "DRAFT_SUPERSEDED" });
  const bar = page.getByRole("region", { name: "确认操作" });
  await expect(bar.getByRole("alert")).toContainText(
    "这次没有保存。有新的整理结果（陈一，10:32），你正在改的是旧的一份。",
  );
  await expect(bar.getByRole("button", { name: "放弃我的修改，载入新结果" })).toBeVisible();
  await expectLeaveAsks(page);
});

test("存成功后确认被 RECORD_DELETED 拒绝：第一次就显示“有记录被删除”；离开先问", async ({
  page,
}) => {
  await openConflictAfterSave(page, { reason: "RECORD_DELETED", by_name: null, at: null });
  const bar = page.getByRole("region", { name: "确认操作" });
  await expect(bar.getByRole("alert")).toContainText(
    "这次没有保存。有记录被删除，资料正在重新整理。",
  );
  await expectLeaveAsks(page);
});

test("存成功后确认被 DRAFT_EDITED 拒绝，按“先回去看看我改了什么”：修改仍算没保存，离开先问", async ({
  page,
}) => {
  await openConflictAfterSave(page, { reason: "DRAFT_EDITED" });
  const sheet = page.getByRole("dialog", { name: "这份资料刚被别人改过" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "先回去看看我改了什么" }).click();
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");
  await expectLeaveAsks(page);
});

/*
 * QA EA-QA-24（ADR 0014 增补 C.9）：管理员 A 先存了修改，B 的页面还是旧的一份，B 拆分。
 * 拆分请求带上页面显示的草稿和 revision；服务器回答 DRAFT_EDITED，页面按确认被拒绝的办法处理
 * （冲突面板），A 的修改不丢；载入最新的之后再拆分，带新的 revision，成功。
 */
test("别人刚存了修改、我再拆分：冲突面板；载入最新的之后带新 revision 再拆分成功", async ({
  page,
}) => {
  await page.clock.setFixedTime(NOW);
  const older = multiLead();
  const olderDraft = older.draft as Record<string, unknown>;
  const newerDraft = {
    ...olderDraft,
    revision: 2,
    candidate_data: { ...MULTI_FIELDS, moq: "A 改的 500 个" },
    updated_by_name: "陈一",
    updated_at: SAME_DAY,
  };
  let current: unknown = older;
  const sent: { draft_id: string; revision: number }[] = [];
  await open(page, older, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p === `/split-prompts/${PROMPT_ID}/split`) {
      const body = route.request().postDataJSON();
      sent.push({ draft_id: body.draft_id, revision: body.revision });
      if (body.revision !== newerDraft.revision)
        return apiError(route, 409, "DRAFT_STATE_CHANGED", "这份资料刚被别人改过。", {
          reason: "DRAFT_EDITED",
          by_name: "陈一",
          at: SAME_DAY,
          by_me: false,
        });
      return json(route, {
        copies: [{ id: "c1" }, { id: "c2" }],
        lead_deleted: false,
        holder_name: "王小雨",
      });
    }
    return false;
  });
  current = { ...older, draft: newerDraft }; // A 已经存好；B 的页面还是旧的
  await pressSplit(page);
  const sheet = page.getByRole("dialog", { name: "这份资料刚被别人改过" });
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText("陈一 在 10:32");
  await expect(sheet).toContainText("起订量");
  await expect(page.getByRole("dialog", { name: "拆成 2 条？" })).toHaveCount(0);
  await shoot(page, DIR, "38-split-draft-edited");
  await sheet.getByRole("button", { name: "放弃我的修改，用最新的" }).click();
  await expect(page.getByLabel("起订量", { exact: true })).toHaveValue("A 改的 500 个");
  await pressSplit(page);
  await expect(page).toHaveURL(/\/inbox$/);
  expect(sent).toEqual([
    { draft_id: DRAFT_ID, revision: 1 },
    { draft_id: DRAFT_ID, revision: 2 },
  ]);
});

/*
 * Designer 复核 1f44ebc：整理还在进行（页面每 4 秒读一次），拆分面板开着、没有本地修改时，后台读取
 * 可能把表单换成同事刚存的新草稿。拆分仍要带面板打开时那一份的 revision，服务器拒绝，走冲突处理。
 */
test("拆分面板开着时后台读取带来同事的新草稿：拆分仍带打开时的 revision，出现冲突面板", async ({
  page,
}) => {
  await page.clock.setFixedTime(NOW);
  const processing = {
    state: "processing",
    count: 1,
    run_id: null,
    error_code: null,
    failure_kind: null,
    has_pending_draft: true,
  };
  const older = { ...multiLead(), processing };
  const newer = {
    ...older,
    draft: {
      ...(older.draft as Record<string, unknown>),
      revision: 2,
      candidate_data: { ...MULTI_FIELDS, moq: "陈一改的 800 个" },
      updated_by_name: "陈一",
      updated_at: SAME_DAY,
    },
  };
  let current: unknown = older;
  let reads = 0;
  const sent: number[] = [];
  await open(page, older, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) {
      reads += 1;
      return json(route, current);
    }
    if (p === `/split-prompts/${PROMPT_ID}/split`) {
      const body = route.request().postDataJSON();
      sent.push(body.revision);
      if (body.revision !== 2)
        return apiError(route, 409, "DRAFT_STATE_CHANGED", "这份资料刚被别人改过。", {
          reason: "DRAFT_EDITED",
          by_name: "陈一",
          at: SAME_DAY,
          by_me: false,
        });
      return json(route, { copies: [{ id: "c1" }, { id: "c2" }], lead_deleted: false });
    }
    return false;
  });
  await page.getByRole("button", { name: "拆成 2 条，我来分文字" }).click();
  const splitSheet = page.getByRole("dialog", { name: "拆成 2 条？" });
  await expect(splitSheet).toBeVisible();
  // 同事存了修改；等后台读取把新草稿带回来（表单没有修改，会被换成新的一份）。
  current = newer;
  const before = reads;
  await expect.poll(() => reads, { timeout: 12_000 }).toBeGreaterThan(before);
  await expect(page.getByLabel("起订量", { exact: true })).toHaveValue("陈一改的 800 个");
  await splitSheet.getByRole("button", { name: "拆成 2 条", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "这份资料刚被别人改过" })).toBeVisible();
  expect(sent).toEqual([1]);
  await expect(page).not.toHaveURL(/\/inbox$/);
});

/*
 * QA EA-QA-24 之后：拆分因同事的修改被拒绝，用户先回去看自己的修改（表单还是旧的一份），再按
 * “不是，只有 1 位客户”。服务器记下（200）后提示块消失，确认不再被它挡住；表单和修改不动。
 */
test("拆分被拒绝后在旧表单上选“不是”：提示块消失、确认不再被挡，表单和修改不动", async ({
  page,
}) => {
  await page.clock.setFixedTime(NOW);
  const older = multiLead();
  const newer = {
    ...older,
    draft: {
      ...(older.draft as Record<string, unknown>),
      revision: 2,
      candidate_data: { ...MULTI_FIELDS, moq: "陈一改的 800 个" },
    },
  };
  let current: unknown = older;
  const sent: string[] = [];
  await open(page, older, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p === `/split-prompts/${PROMPT_ID}/split`)
      return apiError(route, 409, "DRAFT_STATE_CHANGED", "这份资料刚被别人改过。", {
        reason: "DRAFT_EDITED",
        by_name: "陈一",
        at: SAME_DAY,
        by_me: false,
      });
    if (p === `/split-prompts/${PROMPT_ID}/decision`)
      return json(route, { draft: { ...newer.draft, split_prompt: null } });
    if (p.startsWith(`/lead-drafts/${DRAFT_ID}`)) {
      // 改过字段时先存草稿：拿着旧 revision，服务器按版本冲突拒绝。
      sent.push(`${method} ${route.request().postDataJSON().revision}`);
      return apiError(route, 409, "DRAFT_STATE_CHANGED", "这份资料刚被别人改过。", {
        reason: "DRAFT_EDITED",
        by_name: "陈一",
        at: SAME_DAY,
        by_me: false,
      });
    }
    return false;
  });
  await page.getByLabel("国家", { exact: true }).fill("Poland（华沙）"); // 用户自己的修改
  current = newer; // 同事已经存了修改；页面还是旧的一份
  await pressSplit(page);
  const conflict = page.getByRole("dialog", { name: "这份资料刚被别人改过" });
  await conflict.getByRole("button", { name: "先回去看看我改了什么" }).click();
  await expect(conflict).toBeHidden();

  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await block.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  await expect(page.getByText("已记下：只有 1 位客户。")).toBeVisible();
  await expect(block).toHaveCount(0);
  // 表单仍是旧的一份（没被换成同事的那份）。
  await expect(page.getByLabel("国家", { exact: true })).toHaveValue("Poland（华沙）");
  await expect(page.getByText("陈一改的 800 个")).toHaveCount(0);

  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page.getByText("请先选一个，再确认。")).toHaveCount(0);
  // 确认真的发出去了（先存草稿，带旧的 revision 1），由服务器按版本冲突处理。
  await expect.poll(() => sent).toEqual(["PATCH 1"]);
  await expect(page.getByRole("dialog", { name: "这份资料刚被别人改过" })).toBeVisible();
});

/*
 * Designer 复核 e58133a：“不是”得到 SPLIT_PROMPT_STALE（提示已经不挂在当前的待确认草稿上）时，
 * 不写“请重新加载”，重新读取，走“有新的整理结果”的处理。红字只属于出错的那条提示。
 */
const NEW_PROMPT_ID = "5b1e0000-0000-4000-8000-000000000002";
const REBUILT = () =>
  multiLead(
    {
      id: NEW_PROMPT_ID,
      mentions: [
        { name: "Jan Kowalski", detail: "波兰 · 五金批发" },
        { name: "Ewa", detail: "网店" },
      ],
    },
    { id: "d0000000-0000-4000-8000-000000000077" },
  );

const REBUILT_SAME_DRAFT = () =>
  multiLead({
    id: NEW_PROMPT_ID,
    mentions: [
      { name: "Jan Kowalski", detail: "波兰 · 五金批发" },
      { name: "Ewa", detail: "网店" },
    ],
  });

async function openStale(page: Page, after: () => unknown) {
  let stale = false;
  await open(page, multiLead(), (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, stale ? after() : multiLead());
    if (p === `/split-prompts/${PROMPT_ID}/decision`) {
      stale = true;
      return apiError(route, 409, "SPLIT_PROMPT_STALE", "这份草稿已有变化，请重新加载。");
    }
    return false;
  });
}

test("“不是”遇到过期提示、没有修改：直接换成最新内容，新提示照常出现，没有红字", async ({
  page,
}) => {
  await openStale(page, REBUILT);
  await page.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(block).toContainText("Jan Kowalski");
  await expect(block).not.toContainText("Anna Nowak");
  await expect(page.getByText("这份草稿已有变化，请重新加载。")).toHaveCount(0);
  await expect(block.getByRole("alert")).toHaveCount(0);
  await expect(page.getByText(/有新的整理结果/)).toHaveCount(0);
});

test("“不是”遇到过期提示、有修改：显示“有新的整理结果”和按钮，修改不丢", async ({ page }) => {
  await openStale(page, REBUILT);
  await page.getByLabel("国家", { exact: true }).fill("Poland（华沙）");
  await page.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  await expect(page.getByText(/有新的整理结果/).first()).toBeVisible();
  await expect(
    page.getByRole("button", { name: "放弃我的修改，载入新结果" }).first(),
  ).toBeVisible();
  await expect(page.getByLabel("国家", { exact: true })).toHaveValue("Poland（华沙）");
  await expect(page.getByText("这份草稿已有变化，请重新加载。")).toHaveCount(0);
  await page.getByRole("button", { name: "放弃我的修改，载入新结果" }).first().click();
  await expect(page.getByRole("region", { name: "这段记录里好像有 2 位客户" })).toContainText(
    "Jan Kowalski",
  );
});

test("“不是”的红字不跟到另一条提示上（后台读取换了提示）", async ({ page }) => {
  const processing = {
    state: "processing",
    count: 1,
    run_id: null,
    error_code: null,
    failure_kind: null,
    has_pending_draft: true,
  };
  let swapped = false;
  let reads = 0;
  await open(page, { ...multiLead(), processing }, (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) {
      reads += 1;
      // 同一份草稿上换了一条提示（草稿 ID 不变，核对页不会重新挂载）。
      return json(
        route,
        swapped ? { ...REBUILT_SAME_DRAFT(), processing } : { ...multiLead(), processing },
      );
    }
    if (p === `/split-prompts/${PROMPT_ID}/decision`)
      return apiError(route, 403, "FORBIDDEN", "只有录入人或管理员能处理。");
    return false;
  });
  await page.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(block.getByText("只有录入人或管理员能处理。")).toBeVisible();
  swapped = true;
  const before = reads;
  await expect.poll(() => reads, { timeout: 12_000 }).toBeGreaterThan(before);
  await expect(block).toContainText("Jan Kowalski");
  await expect(page.getByText("只有录入人或管理员能处理。")).toHaveCount(0);
});

test("拆分遇到已作废的提示（SPLIT_PROMPT_STALE）：拆分面板关上、重新读取，新提示照常出现，没有红字", async ({
  page,
}) => {
  let stale = false;
  await open(page, multiLead(), (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, stale ? REBUILT() : multiLead());
    if (p === `/split-prompts/${PROMPT_ID}/split`) {
      stale = true;
      return apiError(route, 409, "SPLIT_PROMPT_STALE", "这份草稿已有变化，请重新加载。");
    }
    return false;
  });
  await pressSplit(page);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(block).toContainText("Jan Kowalski");
  await expect(page.getByText("这份草稿已有变化，请重新加载。")).toHaveCount(0);
  await expect(block.getByRole("alert")).toHaveCount(0);
});

test("有没保存的修改时，写入被拒绝且回答是一个网页（403）：都不叫用户刷新，修改还在", async ({
  page,
}) => {
  const M1_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/m1-review-edits");
  await open(page, multiLead(), (route, method) => {
    if (method === "GET") return false;
    return route.fulfill({ status: 403, contentType: "text/html", body: "<h1>Forbidden</h1>" });
  });
  const product = page.getByLabel("产品", { exact: true });
  const unavailable = page.getByText("服务暂时不可用，请稍后再试。");
  await product.fill("硅胶折叠收纳盒（大号）");

  // “不是，只有 1 位客户”、拆分、存草稿：三种写入各拒绝一次。
  await page.getByRole("button", { name: "不是，只有 1 位客户" }).click();
  await expect(unavailable).toBeVisible();

  await page.getByRole("button", { name: "拆成 2 条，我来分文字" }).click();
  const split = page.getByRole("dialog", { name: "拆成 2 条？" });
  await split.getByRole("button", { name: "拆成 2 条", exact: true }).click();
  await expect(split.getByText("服务暂时不可用，请稍后再试。")).toBeVisible();
  await split.getByRole("button", { name: "先不拆" }).click();

  await page.getByRole("button", { name: "存草稿" }).click();
  await expect(unavailable.first()).toBeVisible();
  await expect(page.getByText("刷新页面")).toHaveCount(0);
  await expect(product).toHaveValue("硅胶折叠收纳盒（大号）");
  await shoot(page, M1_DIR, "07-draft-rejected-unreadable", unavailable.first());
});

/*
 * EA-09 名片和口述不一致（states.md §3.2，样稿 25-10 至 25-18）。截图写到 docs/ux/screenshots/ea-09-review/。
 * 名片内容是写死的，不代表识别过真实名片。
 */
const CARD_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-09-review");
const CARD_MESSAGES = [
  { ...message(1, "不来梅的 Nordlicht 公司，Lena Vogd，要收纳盒。"), capture_kind: "voice" },
  {
    ...message(2, "Lena Vogt\nNordlicht Haushalt GmbH\nlena.vogt@example.com"),
    capture_kind: "card",
  },
];
const NAME_CONFLICT = {
  field: "contact_name",
  target: "contact_name",
  card: "Lena Vogt",
  spoken: "Lena Vogd",
  default: "card",
};

function cardLead(overrides: Draft = {}) {
  return lead({
    messages: CARD_MESSAGES,
    draft: draft({
      included_message_ids: CARD_MESSAGES.map((m) => m.id),
      source_conflicts: [NAME_CONFLICT],
      omitted_notes: [],
      ...overrides,
    }),
  });
}

test("名片冲突：默认选名片，点口述就改字段；看原文标出来源", async ({ page }) => {
  let confirmed: Record<string, unknown> | null = null;
  await open(page, cardLead(), (route, method, p) => {
    if (method === "GET") return false;
    if (p.endsWith("/confirm")) confirmed = route.request().postDataJSON();
    return apiError(route, 409, "DRAFT_CHANGED", "资料有更新。");
  });
  const block = page.getByRole("region", { name: "联系人：名片和口述不一致" });
  await expect(block).toContainText("已按默认选好，不对的点另一个。");
  await expect(block.getByRole("radio", { name: /Lena Vogt/ })).toBeChecked();
  await noHorizontalOverflow(page);
  await shoot(page, CARD_DIR, "12-conflict");
  await block.getByText("Lena Vogd").click();
  await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("Lena Vogd");
  await page.getByLabel("联系人", { exact: true }).fill("Lena V.");
  await expect(block).toContainText("你在下面填了别的内容。");
  await block.getByText("Lena Vogt").click();
  await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("Lena Vogt");

  const sources = page.getByText("看原文：录音 1 段 · 名片 1 张");
  await sources.click();
  await expect(page.getByText("Lena Vogd，要收纳盒。").first()).toBeVisible();
  await shoot(page, CARD_DIR, "13-sources", sources);

  // 有冲突也不拦确认。
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect.poll(() => confirmed).not.toBeNull();
});

/** 确认过的客户再拍一张名片：确认过的公司和电话是手工改的（QA EA-QA-36）。 */
const CONFIRMED = {
  ...FIELDS,
  company: "Nordlicht Import",
  contact_details: "lena.vogt@example.com · +49 170 000 0000",
};
const COMPANY_CONFLICT = {
  ...NAME_CONFLICT,
  field: "company",
  target: "company",
  card: FIELDS.company,
  spoken: CONFIRMED.company,
};
const PHONE_CONFLICT = {
  field: "phone",
  target: "contact_details",
  card: "+49 421 000 0000",
  spoken: "+49 170 000 0000",
  default: "card",
};
const confirmedLead = (conflicts: unknown[], overrides: Draft = {}) => ({
  ...cardLead({ base_version: 1, source_conflicts: conflicts, ...overrides }),
  version: 1,
  confirmed_data: CONFIRMED,
});
const REPLACED_HINT = "已按默认换成名片上的。要保留已确认的，点那一行。";

/** 标题不截断，来源标签完整、在面板里，没有横向滚动。 */
async function conflictFits(page: Page, block: Locator) {
  for (const size of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(size);
    await noHorizontalOverflow(page);
    const cut = await block.evaluate((el) => {
      const edge = el.getBoundingClientRect().right;
      return [...el.querySelectorAll("h3, p, label span")].filter(
        (item) =>
          item.scrollWidth > item.clientWidth + 1 || item.getBoundingClientRect().right > edge,
      ).length;
    });
    expect(cut).toBe(0);
  }
}

test("确认过的客户再拍名片，1 处电话不一致：写明是已确认的，点那一行换回已确认的电话", async ({
  page,
}) => {
  await open(page, confirmedLead([PHONE_CONFLICT]));
  const block = page.getByRole("region", { name: "电话：名片和已确认的资料不一致" });
  await expect(block.getByText(REPLACED_HINT, { exact: true })).toBeVisible();
  await expect(block.getByText("名片（默认）", { exact: true })).toBeVisible();
  await expect(block.getByText("已确认的", { exact: true })).toBeVisible();
  await expect(block.getByText("口述")).toHaveCount(0);
  await conflictFits(page, block);
  await shoot(page, CARD_DIR, "23-confirmed-one", block);
  await block.getByText("已确认的", { exact: true }).click();
  await expect(page.getByRole("textbox", { name: "联系方式", exact: true })).toHaveValue(
    CONFIRMED.contact_details,
  );
});

test("确认过的客户又说了一个新电话再拍名片：整行算已确认的，点了以后两个电话都在", async ({
  page,
}) => {
  const both = `${PHONE_CONFLICT.spoken} / +49 40 222 2222`;
  await open(page, confirmedLead([{ ...PHONE_CONFLICT, spoken: both }]));
  const block = page.getByRole("region", { name: "电话：名片和已确认的资料不一致" });
  await expect(block.getByText(REPLACED_HINT, { exact: true })).toBeVisible();
  await conflictFits(page, block);
  await block.getByText("已确认的", { exact: true }).click();
  await expect(page.getByRole("textbox", { name: "联系方式", exact: true })).toHaveValue(
    new RegExp(both.replaceAll("+", "\\+")),
  );
});

test("确认过的客户再拍名片，都是已确认的：选回已确认的，确认时发的就是它", async ({ page }) => {
  let saved: Record<string, string> | null = null;
  let confirmed = false;
  await open(page, confirmedLead([COMPANY_CONFLICT, PHONE_CONFLICT]), (route, method, p) => {
    if (method === "PATCH") {
      saved = route.request().postDataJSON().fields as Record<string, string>;
      return json(route, draft({ revision: 2, base_version: 1, candidate_data: saved }));
    }
    if (!p.endsWith("/confirm")) return false;
    confirmed = true;
    return json(route, lead({ version: 2, confirmed_data: saved, draft: null }));
  });
  const block = page.getByRole("region", { name: "名片和已确认的资料有 2 处不一致" });
  await expect(block.getByText(REPLACED_HINT, { exact: true })).toBeVisible();
  await expect(block.getByText("已确认的", { exact: true })).toHaveCount(2);
  await conflictFits(page, block);
  await shoot(page, CARD_DIR, "24-confirmed-all", block);
  await block.getByText(CONFIRMED.company).click();
  await block.getByText(PHONE_CONFLICT.spoken).click();
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect.poll(() => confirmed).toBe(true);
  expect(saved).toMatchObject({
    company: CONFIRMED.company,
    contact_details: CONFIRMED.contact_details,
  });
});

test("确认过的客户，有的是已确认的、有的是口述：标题和下一行分开说", async ({ page }) => {
  await open(page, confirmedLead([NAME_CONFLICT, COMPANY_CONFLICT, PHONE_CONFLICT]));
  const block = page.getByRole("region", { name: "有 3 处和名片不一致" });
  await expect(
    block.getByText("已按默认选好，不对的点另一个。其中已确认的资料会换成名片上的。", {
      exact: true,
    }),
  ).toBeVisible();
  await expect(block.getByText("已确认的", { exact: true })).toHaveCount(2);
  await expect(block.getByText("口述", { exact: true })).toHaveCount(1);
  await conflictFits(page, block);
  await shoot(page, CARD_DIR, "25-confirmed-mixed", block);
});

test("确认过的客户，全是这次口述的：和没确认过时一样", async ({ page }) => {
  await open(
    page,
    confirmedLead([NAME_CONFLICT, { ...COMPANY_CONFLICT, spoken: "Nordlicht Handel" }]),
  );
  const block = page.getByRole("region", { name: "名片和口述有 2 处不一致" });
  await expect(block.getByText("已按默认选好，不对的点另一个。", { exact: true })).toBeVisible();
  await expect(block.getByText("口述", { exact: true })).toHaveCount(2);
  await expect(block.getByText(/^已确认的/)).toHaveCount(0);
});

test("确认过的客户再拍名片，只读的人：标题和来源一样，没有标题下那一行", async ({ page }) => {
  await open(page, confirmedLead([PHONE_CONFLICT], { can_edit: false, can_confirm: false }));
  const block = page.getByRole("region", { name: "电话：名片和已确认的资料不一致" });
  await expect(block.getByText("已确认的", { exact: true })).toBeVisible();
  await expect(block.getByText(/已按默认/)).toHaveCount(0);
  await expect(block).toContainText("要由 王小雨 或管理员处理。");
  await conflictFits(page, block);
  await shoot(page, CARD_DIR, "26-confirmed-readonly", block);
});

test("名片冲突：只读的人看得到、点不了", async ({ page }) => {
  await open(page, cardLead({ can_edit: false, can_confirm: false }));
  const block = page.getByRole("region", { name: "联系人：名片和口述不一致" });
  await expect(block.getByRole("radio").first()).toBeDisabled();
  await expect(block).toContainText("要由 王小雨 或管理员处理。");
  await shoot(page, CARD_DIR, "14-conflict-readonly", block);
});

test("名片冲突和多位客户同时出现：多位客户在看原文上面，冲突在看原文下面", async ({ page }) => {
  const body = multiLead({}, { source_conflicts: [NAME_CONFLICT] });
  await open(page, body);
  const tops = await Promise.all(
    [
      page.getByRole("region", { name: "这段记录里好像有 2 位客户" }),
      page.getByText(/^看原文：/),
      page.getByRole("region", { name: "联系人：名片和口述不一致" }),
    ].map(async (item) => (await item.boundingBox())!.y),
  );
  expect([...tops].sort((a, b) => a - b)).toEqual(tops);
});

test("备注放不下：备注下面写没写进去的项", async ({ page }) => {
  await open(
    page,
    cardLead({
      candidate_data: { ...FIELDS, notes: "展位上聊了很久" },
      source_conflicts: [],
      omitted_notes: ["address", "website"],
    }),
  );
  const line = page.getByText("备注放不下了：名片上的地址、网站没写进去，在“看原文”里能看到。");
  await expect(line).toBeVisible();
  await expect(page.getByText("名片和口述不一致")).toHaveCount(0);
  await shoot(page, CARD_DIR, "15-notes-full", line);
});

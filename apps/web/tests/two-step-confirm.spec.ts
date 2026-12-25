import { expect, test, type Page, type Route } from "@playwright/test";
import { FAIR, apiError, json, stub } from "./support/shell-stub";

/*
 * 打开 v2 前必须修好的第 1 条（Designer 验收 df19a5c）：两步确认（改过字段 → 先存草稿、再确认）里，
 * 存草稿成功、确认被拒绝时，页面要用上刚存好的那一份（新的 revision）。以前页面不管它：之后的读取被当成
 * “有新的整理结果”，下一次存草稿或确认拿着旧 revision，弹出写着用户自己名字的“被别人改过”。
 * 覆盖：改过之后 SPLIT_UNDECIDED；存成功后确认被 422 拒绝；之后后退再“存草稿再离开”。
 * 从客户列表点进核对页，替身后端；playwright.back.config.ts 用 Chromium（Edge）和 WebKit（iPhone）各跑一遍。
 * 数据都是虚构的。
 */

const LEAD_ID = "1ead0000-0000-4000-8000-000000000032";
const DRAFT_ID = "d0000000-0000-4000-8000-000000000032";

const FIELDS = {
  company: "Nordlicht Haushalt GmbH",
  contact_name: "Lena Vogt",
  country: "Germany",
  city: "Bremen",
  contact_details: null,
  business_type: null,
  product: "硅胶折叠收纳盒",
  requirements: null,
  quantity: "每色 2000 个",
  moq: null,
  target_price: null,
  delivery_requirement: null,
  next_action: null,
  owner_name: null,
  follow_up_date: null,
  follow_up_date_raw: null,
  notes: null,
};

const draft = {
  id: DRAFT_ID,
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
};

const lead = {
  id: LEAD_ID,
  exhibition_id: FAIR,
  exhibition_name: "法兰克福春季家居展",
  exhibition_timezone: "Europe/Berlin",
  conversation_id: "c0000000-0000-4000-8000-000000000032",
  version: 0,
  confirmed_data: null,
  recorder_name: "王小雨",
  first_captured_at: "2026-03-12T09:14:00Z",
  draft,
  older_messages_before: null,
  messages: [],
  processing: {
    state: "idle",
    count: 0,
    run_id: null,
    error_code: null,
    failure_kind: null,
    has_pending_draft: true,
  },
};

const row = {
  id: LEAD_ID,
  exhibition_id: FAIR,
  conversation_id: lead.conversation_id,
  version: 0,
  confirmed_data: null,
  has_draft: true,
  draft: { candidate_data: FIELDS },
  processing_state: "idle",
  recorder_name: "王小雨",
  first_captured_at: "2026-03-12T09:14:00Z",
  first_captured_at_corrected: false,
};

const PROMPT = {
  id: "5b1e0000-0000-4000-8000-000000000032",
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
};

type Server = {
  /** 每次 PATCH 收到的 revision。 */
  saves: number[];
  /** 每次确认收到的 revision。 */
  confirms: number[];
  current: Omit<typeof lead, "draft"> & {
    draft: Omit<typeof draft, "split_prompt"> & { split_prompt: typeof PROMPT | null };
  };
};

/**
 * 替身服务器：PATCH 按收到的 revision 检查（旧 revision → 409 被别人改过，写的是王小雨自己），
 * 成功后 revision + 1；`confirm` 决定确认怎么回答；`readsFail` 时之后的读取都连不上。
 */
async function openFromList(
  page: Page,
  confirm: (route: Route, server: Server) => Promise<void> | void,
  options: { readsFail?: () => boolean; prompt?: boolean } = {},
) {
  const server: Server = { saves: [], confirms: [], current: lead };
  await stub(page, async (route, method, p) => {
    if (p === `/exhibitions/${FAIR}/leads`)
      return json(route, {
        items: [row],
        next_offset: null,
        exhibition_timezone: "Europe/Berlin",
        counts: { pending: 1 },
        filter: "all",
      });
    if (p === `/leads/${LEAD_ID}`) {
      if (options.readsFail?.()) return route.abort("connectionfailed");
      return json(route, server.current);
    }
    if (p === `/lead-drafts/${DRAFT_ID}` && method === "PATCH") {
      const body = route.request().postDataJSON();
      server.saves.push(body.revision);
      if (body.revision !== server.current.draft.revision)
        return apiError(route, 409, "DRAFT_STATE_CHANGED", "这份资料刚被别人改过。", {
          reason: "DRAFT_EDITED",
          by_name: "王小雨",
          at: "2026-03-12T09:32:00Z",
        });
      const saved = {
        ...server.current.draft,
        revision: body.revision + 1,
        candidate_data: body.fields,
        split_prompt: options.prompt ? PROMPT : null,
      };
      server.current = { ...server.current, draft: saved };
      return json(route, saved);
    }
    if (p === `/lead-drafts/${DRAFT_ID}/confirm`) {
      server.confirms.push(route.request().postDataJSON().revision);
      return confirm(route, server);
    }
    return false;
  });
  await page.goto("/leads");
  await page.getByTestId("lead-card").first().click();
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toBeVisible();
  return server;
}

async function expectNoFalseConflict(page: Page) {
  await expect(page.getByText(/有新的整理结果/)).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "这份资料刚被别人改过" })).toHaveCount(0);
}

test("改过字段再确认、服务器说 SPLIT_UNDECIDED：用存好的那一份，提示块、红字、焦点到标题；再存不当成冲突", async ({
  page,
}) => {
  const server = await openFromList(
    page,
    (route) => apiError(route, 409, "SPLIT_UNDECIDED", "请先处理多位客户提示。"),
    { prompt: true },
  );
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
  const block = page.getByRole("region", { name: "这段记录里好像有 2 位客户" });
  await expect(block.getByRole("alert")).toHaveText("请先选一个，再确认。");
  await expect(page.getByRole("heading", { name: "这段记录里好像有 2 位客户" })).toBeFocused();
  expect(await block.evaluate((el) => el.getBoundingClientRect().top < innerHeight)).toBe(true);
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");
  await expectNoFalseConflict(page);
  expect(server.saves).toEqual([1]);
  expect(server.confirms).toEqual([2]);

  // 再改一处、存草稿：用存好的 revision 2，不弹“被别人改过”。
  await page.getByLabel("数量", { exact: true }).fill("每色 3500 个");
  await page.getByRole("button", { name: "存草稿" }).click();
  await expect.poll(() => server.saves).toEqual([1, 2]);
  await expect(
    page.getByRole("region", { name: "确认操作" }).getByRole("button", { name: "存草稿" }),
  ).toBeEnabled();
  await expectNoFalseConflict(page);
});

test("改过字段再确认、存成功后确认被 422 拒绝：原因照常显示；再点确认只发确认、用新的 revision", async ({
  page,
}) => {
  let reject = true;
  const server = await openFromList(page, (route, s) =>
    reject
      ? apiError(route, 422, "VALIDATION_ERROR", "资料没有通过检查，请再试一次。")
      : json(route, {
          ...s.current,
          version: 1,
          confirmed_data: s.current.draft.candidate_data,
          draft: null,
        }),
  );
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
  const bar = page.getByRole("region", { name: "确认操作" });
  await expect(bar).toContainText("资料没有通过检查，请再试一次。");
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");
  await expectNoFalseConflict(page);
  expect(server.saves).toEqual([1]);
  expect(server.confirms).toEqual([2]);

  reject = false;
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(server.saves).toEqual([1]);
  expect(server.confirms).toEqual([2, 2]);
});

test("存成功后确认被拒绝、之后读不到新版本：再改、后退、“存草稿再离开”用存好的 revision，回到列表", async ({
  page,
}) => {
  let readsFail = false;
  const server = await openFromList(
    page,
    (route) => apiError(route, 422, "VALIDATION_ERROR", "资料没有通过检查，请再试一次。"),
    { readsFail: () => readsFail },
  );
  readsFail = true;
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page.getByRole("region", { name: "确认操作" })).toContainText(
    "资料没有通过检查，请再试一次。",
  );
  await expectNoFalseConflict(page);

  await page.getByLabel("数量", { exact: true }).fill("每色 4000 个");
  await page.goBack();
  const sheet = page.getByRole("dialog", { name: "改了 1 处，还没保存" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "存草稿再离开" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  expect(server.saves).toEqual([1, 2]);
  await expectNoFalseConflict(page);
});

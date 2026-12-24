import { expect, test, type Page } from "@playwright/test";
import { FAIR, json, stub } from "./support/shell-stub";

/*
 * 浏览器后退（安卓返回键、iOS 滑动返回、后退按钮）在核对页有没保存的修改时，打开和返回条同一个离开面板
 * （EA-18 第 6 条 D-01，QA EA-QA-23）。从客户列表点进来（同一文档内导航），替身后端。
 * playwright.back.config.ts 用 Chromium（Edge）和 WebKit（iPhone）各跑一遍。数据都是虚构的。
 */

const LEAD_ID = "1ead0000-0000-4000-8000-000000000031";
const DRAFT_ID = "d0000000-0000-4000-8000-000000000031";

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
  conversation_id: "c0000000-0000-4000-8000-000000000031",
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

type Extra = Parameters<typeof stub>[1];

/** 从客户列表点进核对页（同一文档内导航，和 QA 复现的路径一样）。 */
async function openFromList(page: Page, extra?: Extra) {
  await stub(page, async (route, method, p) => {
    if (extra && (await extra(route, method, p)) !== false) return;
    if (p === `/exhibitions/${FAIR}/leads`)
      return json(route, { items: [row], next_offset: null, exhibition_timezone: "Europe/Berlin" });
    if (p === `/leads/${LEAD_ID}`) return json(route, lead);
    return false;
  });
  await page.goto("/leads");
  await page
    .getByRole("region", { name: "客户记录" })
    .getByRole("link", { name: /查看并编辑/ })
    .click();
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD_ID}$`));
}

const leaveSheet = (page: Page) => page.getByRole("dialog", { name: "改了 1 处，还没保存" });

test("有修改时后退：打开离开面板；留在这里后地址不变，再后退再打开；不保存，离开回到列表", async ({
  page,
}) => {
  await openFromList(page);
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.goBack();
  const sheet = leaveSheet(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.getByRole("button", { name: "存草稿再离开" })).toBeVisible();
  await expect(sheet.getByRole("button", { name: "不保存，离开" })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD_ID}$`));
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");

  await sheet.getByRole("button", { name: "留在这里" }).click();
  await expect(sheet).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD_ID}$`));
  await page.goBack();
  await expect(leaveSheet(page)).toBeVisible();
  await expect(page.getByLabel("数量", { exact: true })).toHaveValue("每色 3000 个");

  await leaveSheet(page).getByRole("button", { name: "不保存，离开" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("region", { name: "客户记录" })).toBeVisible();
});

test("有修改时后退，存草稿再离开：存成功后回到列表", async ({ page }) => {
  const saves: unknown[] = [];
  await openFromList(page, (route, method, p) => {
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      const body = route.request().postDataJSON();
      saves.push(body);
      return json(route, { ...draft, revision: 2, candidate_data: body.fields });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.goBack();
  await leaveSheet(page).getByRole("button", { name: "存草稿再离开" }).click();
  await expect(page).toHaveURL(/\/leads$/);
  expect(saves).toHaveLength(1);
});

test("没有修改时一次后退就离开；修改又改回原值后也一样", async ({ page }) => {
  await openFromList(page);
  await page.goBack();
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page
    .getByRole("region", { name: "客户记录" })
    .getByRole("link", { name: /查看并编辑/ })
    .click();
  await expect(page.getByRole("heading", { name: "核对整理结果" })).toBeVisible();
  const quantity = page.getByLabel("数量", { exact: true });
  await quantity.fill("每色 3000 个");
  await quantity.fill("每色 2000 个");
  await page.waitForTimeout(300);
  await page.goBack();
  await expect(page).toHaveURL(/\/leads$/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("确认进行中按后退：打开离开面板；留在这里后确认照常完成，去待处理", async ({ page }) => {
  let release: () => void = () => undefined;
  await openFromList(page, async (route, method, p) => {
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      const body = route.request().postDataJSON();
      return json(route, { ...draft, revision: 2, candidate_data: body.fields });
    }
    if (p.endsWith("/confirm")) {
      await new Promise<void>((resolve) => (release = resolve));
      return json(route, { ...lead, version: 1, confirmed_data: FIELDS, draft: null });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page.getByRole("button", { name: "正在确认…" })).toBeVisible();
  await page.goBack();
  const sheet = leaveSheet(page);
  await expect(sheet).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD_ID}$`));
  await sheet.getByRole("button", { name: "留在这里" }).click();
  release();
  await expect(page).toHaveURL(/\/inbox$/);
  // 确认成功后去待处理时盖掉守卫条目：后退一次回到核对页这一条，不会多停一次。
  await expect(page.getByRole("status").filter({ hasText: "已确认。" })).toBeVisible();
});

test("确认还没结束时，离开面板里的“存草稿再离开”不能点（返回条和后退都一样），不发保存请求", async ({
  page,
}) => {
  let release: () => void = () => undefined;
  let confirming = false;
  let savesWhileConfirming = 0;
  await openFromList(page, async (route, method, p) => {
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      if (confirming) savesWhileConfirming += 1;
      const body = route.request().postDataJSON();
      return json(route, { ...draft, revision: 2, candidate_data: body.fields });
    }
    if (p.endsWith("/confirm")) {
      confirming = true;
      await new Promise<void>((resolve) => (release = resolve));
      return json(route, { ...lead, version: 1, confirmed_data: FIELDS, draft: null });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await expect(page.getByRole("button", { name: "正在确认…" })).toBeVisible();

  // 从返回条打开。
  await page.getByRole("link", { name: /客户列表/ }).click();
  let sheet = leaveSheet(page);
  await expect(sheet.getByRole("button", { name: "存草稿再离开" })).toBeDisabled();
  await expect(sheet.getByRole("button", { name: "不保存，离开" })).toBeEnabled();
  await sheet.getByRole("button", { name: "存草稿再离开" }).click({ force: true });
  await sheet.getByRole("button", { name: "留在这里" }).click();

  // 从浏览器后退打开。
  await page.goBack();
  sheet = leaveSheet(page);
  await expect(sheet.getByRole("button", { name: "存草稿再离开" })).toBeDisabled();
  await sheet.getByRole("button", { name: "存草稿再离开" }).click({ force: true });
  await sheet.getByRole("button", { name: "留在这里" }).click();
  expect(savesWhileConfirming).toBe(0);
  release();
  await expect(page).toHaveURL(/\/inbox$/);
});

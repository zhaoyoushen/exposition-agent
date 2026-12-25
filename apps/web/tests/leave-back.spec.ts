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
      return json(route, {
        items: [row],
        next_offset: null,
        exhibition_timezone: "Europe/Berlin",
        counts: { pending: 1 },
        filter: "all",
      });
    if (p === `/leads/${LEAD_ID}`) return json(route, lead);
    return false;
  });
  await page.goto("/leads");
  await page.getByTestId("lead-card").first().click();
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
  await expect(page.getByRole("region", { name: "客户列表" })).toBeVisible();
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

  await page.getByTestId("lead-card").first().click();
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

  // 从浏览器后退打开。先等离开面板真的关了、守卫条目在历史最上面：否则 WebKit 上后退会真的离开页面，
  // 面板不出现（本机 WebKit 重复 70 次没复现，只能按这个唯一依赖时序的步骤加等待）。
  await expect(sheet).toBeHidden();
  await expect.poll(() => guardOnTop(page)).toBe(true);
  await page.goBack();
  sheet = leaveSheet(page);
  await expect(sheet.getByRole("button", { name: "存草稿再离开" })).toBeDisabled();
  await sheet.getByRole("button", { name: "存草稿再离开" }).click({ force: true });
  await sheet.getByRole("button", { name: "留在这里" }).click();
  expect(savesWhileConfirming).toBe(0);
  release();
  await expect(page).toHaveURL(/\/inbox$/);
});

// ---- Designer 验收（a75ec9e）：守卫丢失、两个面板一起关后滚不动、滚动位置跳动 ----

const PROMPT_ID = "5b1e0000-0000-4000-8000-000000000031";

function longMessage(sequence: number) {
  return {
    id: `m0000000-0000-4000-8000-0000000003${String(sequence).padStart(2, "0")}`,
    client_message_id: `c0000000-0000-4000-8000-0000000003${String(sequence).padStart(2, "0")}`,
    content: `第 ${sequence} 条：${"汉堡的进口商要硅胶折叠收纳盒三种颜色，每色两千个，下周二联系。".repeat(4)}`,
    recorded_at: "2026-03-12T09:14:00Z",
    captured_at: "2026-03-12T09:14:00Z",
    captured_at_corrected: false,
    created_by_name: "王小雨",
    sequence,
    can_delete: true,
    processing_state: "processed",
    delete_effect: "rebuild",
  };
}

/** 有很多条记录的客户：页面够长，能测滚动位置。 */
const tallLead = { ...lead, messages: Array.from({ length: 10 }, (_, i) => longMessage(i + 1)) };

async function canScroll(page: Page) {
  return page.evaluate(
    () =>
      getComputedStyle(document.documentElement).overflow !== "hidden" &&
      getComputedStyle(document.body).overflow !== "hidden",
  );
}

/** 核对页的后退守卫条目（use-back-guard.ts 的 GUARD 标记）在历史最上面。 */
async function guardOnTop(page: Page) {
  return page.evaluate(() =>
    Boolean((window.history.state as Record<string, unknown> | null)?.__eaLeaveGuard),
  );
}

/** 页面比视口高、滚动锁已解开（轮询：两个面板一起卸载后才解锁），并且真的能滚下去。 */
async function expectScrollable(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollHeight > innerHeight + 200))
    .toBe(true);
  await expect.poll(() => canScroll(page)).toBe(true);
  await expect
    .poll(() =>
      page.evaluate(() => {
        window.scrollTo(0, 200);
        return window.scrollY;
      }),
    )
    .toBeGreaterThan(0);
}

/** 页面上一个靠下、但不到底的滚动位置。 */
async function scrollDown(page: Page): Promise<number> {
  const y = await page.evaluate(() => {
    const target = Math.min(900, document.documentElement.scrollHeight - innerHeight - 20);
    window.scrollTo(0, target);
    return Math.round(window.scrollY);
  });
  expect(y).toBeGreaterThan(200);
  await page.waitForTimeout(100);
  return y;
}

async function expectScrollY(page: Page, y: number, step: string) {
  await page.waitForTimeout(700); // 撤掉守卫要等 400ms，再等两帧
  const now = await page.evaluate(() => window.scrollY);
  expect(Math.abs(now - y), `${step}: ${y} → ${now}`).toBeLessThanOrEqual(2);
}

/**
 * 不滚动地点按钮：Playwright 的 click 会先把目标滚进视口，底部固定操作栏里的按钮会让页面滚动，
 * 测滚动位置时用元素自己的 click()。
 */
async function clickInPlace(page: Page, name: string) {
  await page
    .getByRole("button", { name, exact: true })
    .evaluate((el) => (el as HTMLElement).click());
}

/** 同一个字段连续两个 input 事件（同步），像输入法先删拼音再插入汉字。 */
async function inputSync(page: Page, label: string, values: string[]) {
  await page.getByLabel(label, { exact: true }).evaluate((el, list) => {
    const field = el as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    for (const value of list) {
      setter.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }, values);
}

test("修改很快“没了又有了”（同步两次输入）：守卫不丢，后退打开面板", async ({ page }) => {
  await openFromList(page);
  const quantity = page.getByLabel("数量", { exact: true });
  await quantity.fill("每色 3000 个");
  await page.waitForTimeout(100);
  await inputSync(page, "数量", ["每色 2000 个", "每色 4000 个"]);
  await quantity.press("End");
  await quantity.pressSequentially("左右");
  await page.waitForTimeout(600);
  await page.goBack();
  await expect(leaveSheet(page)).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD_ID}$`));
  await expect(quantity).toHaveValue("每色 4000 个左右");
});

test("拆分进行中按后退、两个面板叠在一起：拆分成功到待处理后页面能滚动", async ({ page }) => {
  const multi = {
    ...tallLead,
    draft: {
      ...draft,
      split_prompt: {
        id: PROMPT_ID,
        kind: "record",
        mentions: [
          { name: "Anna Nowak", detail: "波兰" },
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
      },
    },
  };
  let release: () => void = () => undefined;
  // 拆分成功后去的待处理要比视口高，“能滚动”才有意义（WebKit 上待处理还没读到、页面不够高时
  // 去看，偶尔失败）。12 条要核对的文字，数据都是虚构的。
  const review = Array.from({ length: 12 }, (_, i) => ({
    id: `5e0e0000-0000-4000-8000-0000000002${String(i).padStart(2, "0")}`,
    content: `虚构的展位记录 ${i + 1}：客户问了硅胶收纳盒的报价和交期。`,
    original_content: `虚构的展位记录 ${i + 1}：客户问了硅胶收纳盒的报价和交期。`,
    capture_kind: "text",
    captured_at: "2026-03-12T09:14:00Z",
    created_by: "u0000000-0000-4000-8000-000000000001",
    created_by_name: "王小雨",
    is_mine: true,
    resolution: "needs_selection",
  }));
  await openFromList(page, async (route, _method, p) => {
    if (p === "/me/pending")
      return json(route, {
        retry: [],
        review,
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: review.length,
        exhibition_timezone: "Europe/Berlin",
      });
    if (p === `/leads/${LEAD_ID}`) return json(route, multi);
    if (p === `/split-prompts/${PROMPT_ID}/split`) {
      await new Promise<void>((resolve) => (release = resolve));
      return json(route, { copies: [{ id: "a" }, { id: "b" }], lead_deleted: false });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "拆成 2 条，我来分文字" }).click();
  await page
    .getByRole("dialog", { name: "拆成 2 条？" })
    .getByRole("button", { name: "拆成 2 条" })
    .click();
  await page.goBack();
  await expect(leaveSheet(page)).toBeVisible();
  release();
  await expect(page).toHaveURL(/\/inbox$/);
  // 先等待处理的内容出来、页面比视口高，再看滚动锁已解开、真的能滚。
  await expect(page.getByText("虚构的展位记录 12", { exact: false })).toBeVisible();
  await expectScrollable(page);
  await page
    .getByRole("navigation", { name: "主导航" })
    .getByRole("link", { name: "客户" })
    .click();
  await expect(page).toHaveURL(/\/leads$/);
  await expect.poll(() => canScroll(page)).toBe(true);
});

test("删除客户进行中按后退、两个面板叠在一起：删除成功回到列表后页面能滚动", async ({ page }) => {
  let release: () => void = () => undefined;
  // 删除成功后回到的列表要比视口高，“能滚动”才有意义（Designer 复核：WebKit 上列表还没读到、
  // 页面还不够高时就去滚，偶尔失败）。
  const rows = Array.from({ length: 12 }, (_, i) => ({
    ...row,
    id: `1ead0000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
    conversation_id: `c0000000-0000-4000-8000-0000000001${String(i).padStart(2, "0")}`,
  }));
  let deleted = false;
  await openFromList(page, async (route, method, p) => {
    if (p === `/exhibitions/${FAIR}/leads` && deleted)
      return json(route, {
        items: rows,
        next_offset: null,
        exhibition_timezone: "Europe/Berlin",
        counts: { pending: rows.length },
        filter: "all",
      });
    if (p === `/leads/${LEAD_ID}/delete-summary`)
      return json(route, {
        record_count: 0,
        others_record_count: 0,
        other_recorder_count: 0,
        other_recorders: [],
      });
    if (p === `/leads/${LEAD_ID}` && method === "DELETE") {
      await new Promise<void>((resolve) => (release = resolve));
      deleted = true;
      return route.fulfill({ status: 204, body: "" });
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "删除这位客户" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除客户" }).click();
  await page.goBack();
  await expect(leaveSheet(page)).toBeVisible();
  release();
  await expect(page).toHaveURL(/\/leads$/);
  // 先等列表内容：卡片都出来了、页面比视口高，再看能不能滚。
  await expect(page.getByTestId("lead-card")).toHaveCount(rows.length);
  await expectScrollable(page);
});

test("确认进行中按后退，再出现“已被别人确认”面板，点按钮两个面板一起关：页面能滚动", async ({
  page,
}) => {
  let release: () => void = () => undefined;
  let confirmed = false;
  await openFromList(page, async (route, method, p) => {
    if (p === `/leads/${LEAD_ID}` && confirmed)
      return json(route, { ...tallLead, version: 1, confirmed_data: FIELDS, draft: null });
    if (p === `/leads/${LEAD_ID}`) return json(route, tallLead);
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      const body = route.request().postDataJSON();
      return json(route, { ...draft, revision: 2, candidate_data: body.fields });
    }
    if (p.endsWith("/confirm")) {
      await new Promise<void>((resolve) => (release = resolve));
      confirmed = true;
      return json(
        route,
        {
          error: {
            code: "DRAFT_STATE_CHANGED",
            message: "已确认",
            retryable: false,
            details: {
              reason: "LEAD_CONFIRMED",
              by_name: "陈一",
              at: "2026-03-12T09:32:00Z",
              by_me: false,
            },
          },
        },
        409,
      );
    }
    return false;
  });
  await page.getByLabel("数量", { exact: true }).fill("每色 3000 个");
  await page.getByRole("button", { name: "确认客户资料" }).click();
  await page.goBack();
  await expect(leaveSheet(page)).toBeVisible();
  release();
  const confirmedSheet = page.getByRole("dialog", { name: "这位客户已经被确认了" });
  await expect(confirmedSheet).toBeVisible();
  await confirmedSheet.getByRole("button", { name: "放弃我的修改，看已确认的资料" }).click();
  await expect(page.getByRole("heading", { name: "已确认资料" })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await canScroll(page)).toBe(true);
});

test("滚动位置不跳：存草稿成功、改回原值、没确认成功、后退再“留在这里”", async ({ page }) => {
  let confirmFails = true;
  // 和真实服务器一样：存草稿之后再读取，得到的是存好的那一份。
  let current = { ...tallLead };
  await openFromList(page, async (route, method, p) => {
    if (p === `/leads/${LEAD_ID}`) return json(route, current);
    if (p.startsWith("/lead-drafts/") && method === "PATCH") {
      const body = route.request().postDataJSON();
      const saved = { ...draft, revision: body.revision + 1, candidate_data: body.fields };
      current = { ...current, draft: saved };
      return json(route, saved);
    }
    if (p.endsWith("/confirm") && confirmFails) return route.abort("connectionfailed");
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    return false;
  });
  const quantity = page.getByLabel("数量", { exact: true });

  // 存草稿成功。
  await quantity.fill("每色 3000 个");
  let y = await scrollDown(page);
  await clickInPlace(page, "存草稿");
  await expect(page.getByRole("button", { name: "存草稿" })).toBeEnabled();
  await expectScrollY(page, y, "存草稿成功");

  // 改回原值（存好的是 3000，改成别的再改回 3000）。
  await quantity.fill("每色 5000 个");
  y = await scrollDown(page);
  await inputSync(page, "数量", ["每色 3000 个"]);
  await expectScrollY(page, y, "改回原值");

  // 没确认成功（先存再确认，确认没回应、查询说没处理）。
  await quantity.fill("每色 6000 个");
  y = await scrollDown(page);
  await clickInPlace(page, "确认客户资料");
  await expect(page.getByText("没确认成功，请再试一次。")).toBeVisible();
  await expectScrollY(page, y, "没确认成功");
  confirmFails = false;

  // 后退打开面板，再“留在这里”。
  await quantity.fill("每色 7000 个");
  y = await scrollDown(page);
  await page.goBack();
  await expect(leaveSheet(page)).toBeVisible();
  await leaveSheet(page).getByRole("button", { name: "留在这里" }).click();
  await expect(leaveSheet(page)).toBeHidden();
  await expectScrollY(page, y, "后退再留在这里");
});

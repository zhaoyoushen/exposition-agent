import { expect, test, type Locator, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { cleanupTestUsers } from "./support/cleanup-users";
import { stackStatus } from "./support/invite-stack";
import { requireSameStack } from "./support/isolated-stack";
import { createEmptyLead } from "./support/empty-lead";

// 必须使用 playwright.workflow.config.ts：模型为替身，其他链路是真实本地服务。
test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires explicit local Supabase opt-in");

test("文字原文、失败重试入口、草稿修改、确认和 Excel（AI 替身）", async ({ page, request }) => {
  test.setTimeout(180_000);
  // 只用隔离的测试栈，不碰开发者自己的栈（54321/54322）：TEST_SUPABASE_WORKDIR 指定的栈，
  // 并且和后端用的 DATABASE_URL、SUPABASE_URL 是同一个（tests/support/isolated-stack.ts）。
  const root = path.resolve(__dirname, "../../..");
  const status = stackStatus();
  requireSameStack(status);
  const admin = {
    apikey: status.SERVICE_ROLE_KEY,
    Authorization: `Bearer ${status.SERVICE_ROLE_KEY}`,
  };
  const email = `workflow-${randomUUID()}@example.test`,
    password = `${randomUUID()}Aa1!`;
  const created = await request.post(`${status.API_URL}/auth/v1/admin/users`, {
    headers: admin,
    data: { email, password, email_confirm: true },
  });
  expect(created.ok()).toBeTruthy();
  const user = await created.json();
  try {
    await page.goto("/login");
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    // 新账号没有展会：记录页提示先建展会（EA-16 外壳），新建后回到记录页。
    await page.getByRole("link", { name: "新建展会" }).click();
    await page.getByLabel("展会名称").fill("文字闭环测试展");
    await page.getByRole("button", { name: "创建展会" }).click();
    const nav = page.getByRole("navigation", { name: "主导航" });
    // EA-19：客户列表没有“新建客户”按钮（PO）。这一段测客户页上的保存原文，经接口建一位空客户再打开；
    // 用户自己新建客户的路径（“记录”里打字 → 创建新客户）在下面第 2 条记录那里测。
    await expect(page).not.toHaveURL(/\/new$/);
    await expect(nav).toBeVisible();
    const firstLead = await createEmptyLead(request, status, email, password);
    await page.goto(`/leads/${firstLead}`);
    // EA-08：“补充一条”先存进手机，联网后直接补充给这位客户（PO Q4）；EA-05：提交后不等 AI，
    // 横幅“正在整理”，后台失败后轮询显示失败横幅。
    await addTyped(page, "失败测试：这段原文需要保存。");
    await expect(page.getByRole("article", { name: "第 1 条记录" })).toBeVisible({
      timeout: 20_000,
    });
    const failedBanner = page.getByRole("alert").filter({ hasText: "有 1 条记录整理失败" });
    await expect(failedBanner).toContainText("AI 服务暂时用不了，请稍后再重新整理。", {
      timeout: 20_000,
    });
    await page.reload();
    const firstRecord = page.getByRole("article", { name: "第 1 条记录" });
    await expect(firstRecord).toContainText("这段原文需要保存");
    await expect(firstRecord).toContainText("整理失败");
    await page.getByRole("button", { name: "重新整理" }).click();
    await expect(failedBanner).toContainText("AI 服务暂时用不了", { timeout: 20_000 });
    await page.getByRole("link", { name: "客户列表" }).click();
    await expect(page.getByRole("region", { name: "客户列表" })).toBeVisible();
    await expect(page.getByRole("region", { name: "展会公共记录" })).toHaveCount(0);
    // EA-07：记录首页打字 → 待处理 › 核对文字 → 选归属，开始整理（一个请求）。
    await recordTyped(page, nav, "展会笔记：午休时间");
    await review(page, nav, "展会笔记：午休时间", "只是展会笔记，不是客户");
    await expect(page.getByRole("link", { name: /展会笔记（1）/ })).toBeVisible({
      timeout: 20_000,
    });
    await recordTyped(page, nav, "John 来自法国，需要 500 个棉布袋。");
    const newLead = await review(page, nav, "John 来自法国", "新客户");
    const leadUrl = new URL(`/leads/${newLead}`, page.url()).toString();
    await page.goto(leadUrl);
    // 分配到客户时服务器已登记后台整理，详情页轮询到结果。
    await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("John", {
      timeout: 20_000,
    });
    await page.getByLabel("数量", { exact: true }).fill("600 个");
    await page.getByRole("button", { name: "存草稿" }).click();
    await page.reload();
    await expect(page.getByLabel("数量", { exact: true })).toHaveValue("600 个");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: "../../artifacts/m2-draft-mobile.png", fullPage: true });
    await page.getByRole("button", { name: "确认客户资料", exact: true }).click();
    // EA-18：确认成功后回到待处理，提示条“X 已确认。会出现在导出的 Excel 里。”
    await expect(page).toHaveURL(/\/inbox$/);
    await expect(page.getByRole("status").filter({ hasText: "已确认。" })).toBeVisible();
    await page.goto(leadUrl);
    await expect(page.getByRole("definition").filter({ hasText: "600 个" })).toBeVisible();
    await page.getByRole("button", { name: "编辑已确认资料" }).click();
    // 手工草稿里备注是空的，在“没提到的”里，先点“填写”。
    await page
      .getByRole("region", { name: "没提到的" })
      .getByRole("button", { name: "填写" })
      .click();
    await page.getByLabel("备注", { exact: true }).fill("回访确认");
    await page.getByRole("button", { name: "确认客户资料", exact: true }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await page.goto(leadUrl);
    await page.getByRole("link", { name: "客户列表" }).click();
    // EA-19 卡片：整张卡片是链接，卡片上没有删除。
    const customerList = page.getByRole("region", { name: "客户列表" });
    const customerCards = customerList.getByRole("list", { name: "客户" }).getByRole("link");
    await expect(customerCards).toHaveCount(2);
    await expect(customerCards.filter({ hasText: "John" })).toContainText("已确认");
    await expect(customerList.getByRole("button", { name: "删除" })).toHaveCount(0);
    await expect(customerList.getByRole("textbox")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await recordTyped(page, nav, "他把数量改成 800 个");
    await review(page, nav, "他把数量改成 800 个", "existing");
    await page.goto(leadUrl);
    // EA-18 去掉了“相对已确认资料的变更”列表：直接看数量已更新，其他字段保留。
    await expect(page.getByLabel("数量", { exact: true })).toHaveValue("800 个", {
      timeout: 20_000,
    });
    await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("John");
    await expect(page.getByLabel("备注", { exact: true })).toHaveValue("回访确认");
    await page.screenshot({ path: "../../artifacts/m3-history-mobile.png", fullPage: true });
    const stale = await page.context().newPage();
    await stale.goto(leadUrl);
    await stale.getByLabel("备注", { exact: true }).fill("旧页面的未保存备注");
    await page.getByRole("button", { name: "确认客户资料", exact: true }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await stale.getByRole("button", { name: "确认客户资料", exact: true }).click();
    // 别人（另一个标签页）已经确认：冲突面板“这位客户已经被确认了”（EA-18，LEAD_CONFIRMED）。
    await expect(stale.getByRole("dialog", { name: "这位客户已经被确认了" })).toBeVisible();
    await expect(stale.getByLabel("备注", { exact: true })).toHaveValue("旧页面的未保存备注");
    await stale.reload();
    await expect(stale.getByRole("definition").filter({ hasText: "800 个" })).toBeVisible();
    await stale.close();
    // 确认成功后已经在待处理页（EA-18），直接用底部导航。
    await nav.getByRole("link", { name: "我的" }).click();
    await page.getByRole("button", { name: "退出登录" }).click();
    await page.goto(leadUrl);
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(page).toHaveURL(leadUrl);
    await expect(page.getByRole("article", { name: /^第 \d+ 条记录$/ })).toHaveCount(2);
    await expect(page.getByRole("definition").filter({ hasText: "800 个" })).toBeVisible();
    await page.getByRole("link", { name: "客户列表" }).click();
    const downloadPromise = page.waitForEvent("download");
    // 还有没确认过的客户（第一位整理失败的）：先弹提示面板，不拦截（EA-19、样稿 12-01）。
    await page.getByRole("button", { name: "导出", exact: true }).click();
    const exportPanel = page.getByRole("dialog", { name: "导出 Excel" });
    await expect(exportPanel).toContainText("导出只含已确认的 1 位，还有 1 位没有确认过。");
    await exportPanel.getByRole("button", { name: "导出 1 位" }).click();
    const download = await downloadPromise;
    await expect(page.getByRole("status").filter({ hasText: "已导出 1 位" })).toBeVisible();
    expect(download.suggestedFilename()).toBe("confirmed-leads.xlsx");
    await download.saveAs(path.join(root, "artifacts/m2-confirmed-test.xlsx"));
    await page.goto(leadUrl);
    // EA-20 C17：删除客户在详情页“更多操作”里，确认面板读完记录数后才能删除。
    await page.getByRole("button", { name: "删除这位客户" }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toContainText("条记录会一起删除，不能恢复。");
    await sheet.getByRole("button", { name: "删除客户", exact: true }).click();
    await expect(page).toHaveURL(/\/leads$/);
    // 删除后回到列表：先显示离开时的列表（去掉这一位）再刷新，不闪空（EA-14 第 5 条）。
    const list = page.getByRole("region", { name: "客户列表" });
    await expect(list).not.toContainText("John");
    const cards = list.getByRole("list", { name: "客户" }).getByRole("link");
    await expect(cards).toHaveCount(1);
    // 再建一位空客户，从客户详情删除它（卡片上没有删除，PO：删除在客户详情里）。
    const second = await createEmptyLead(request, status, email, password);
    await page.goto(`/leads/${second}`);
    await page.getByText("补充一条").waitFor();
    await page.getByRole("link", { name: "客户列表" }).click();
    await expect(cards).toHaveCount(2);
    await page.goto(`/leads/${second}`);
    await page.getByRole("button", { name: "删除这位客户" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "删除客户", exact: true }).click();
    await expect(page).toHaveURL(/\/leads$/);
    await expect(cards).toHaveCount(1);
  } finally {
    // 先删团队再删账号（见 support/cleanup-users.ts）；失败会让测试失败。
    cleanupTestUsers([user.id]);
  }
});

/** 客户详情“补充一条 › 打字”：存进手机，同步引擎上传到这位客户。 */
async function addTyped(page: Page, text: string) {
  await page.getByRole("button", { name: "打字", exact: true }).click();
  await page.getByLabel("记录内容").fill(text);
  await page.getByRole("button", { name: "存下来" }).click();
}

/** 记录首页“打字记录”：存进手机，上传后进“待处理 › 核对文字”。 */
async function recordTyped(page: Page, nav: Locator, text: string) {
  await nav.getByRole("link", { name: "记录" }).click();
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill(text);
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
}

/**
 * 待处理里打开这条核对文字，选归属后“文字没问题，开始整理”。返回请求里的 lead_id（新客户是前端生成的）。
 * `choice` 为 "existing" 时在“选择客户”面板里选 John。
 */
async function review(page: Page, nav: Locator, text: string, choice: string) {
  await nav.getByRole("link", { name: /待处理/ }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  const link = page.getByRole("link", { name: new RegExp(text) });
  await expect(async () => {
    await page.reload();
    await expect(link).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await link.click();
  if (choice === "existing") {
    await page.getByText("补充给已有客户…").click();
    await page
      .getByRole("dialog", { name: "选择客户" })
      .getByRole("button", { name: /John/ })
      .click();
  } else {
    await page.getByText(choice, { exact: true }).click();
  }
  const sent = page.waitForRequest(
    (request) => request.method() === "POST" && request.url().endsWith("/me/pending/review"),
  );
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  const body = (await sent).postDataJSON() as { lead_id?: string };
  await expect(page).toHaveURL(/\/inbox/);
  return body.lead_id ?? "";
}

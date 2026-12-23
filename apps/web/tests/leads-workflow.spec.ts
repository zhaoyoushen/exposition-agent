import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { cleanupTestUsers } from "./support/cleanup-users";

// 必须使用 playwright.workflow.config.ts：模型为替身，其他链路是真实本地服务。
test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires explicit local Supabase opt-in");

test("文字原文、失败重试入口、草稿修改、确认和 Excel（AI 替身）", async ({ page, request }) => {
  test.setTimeout(180_000);
  const root = path.resolve(__dirname, "../../..");
  const status = JSON.parse(
    execFileSync(
      process.execPath,
      [path.join(root, "node_modules/supabase/dist/supabase.js"), "status", "-o", "json"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ),
  );
  expect(status.API_URL).toBe("http://127.0.0.1:54321");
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
    await nav.getByRole("link", { name: "客户" }).click();
    await page.getByRole("button", { name: "新建客户" }).click();
    await page.getByLabel("刚才聊了什么？").fill("失败测试：这段原文需要保存。");
    // EA-05：保存后不等 AI，新记录带“整理中”，横幅“正在整理”；后台失败后轮询显示失败横幅。
    await page.getByRole("button", { name: "保存原文" }).click();
    await expect(page.getByLabel("刚才聊了什么？")).toHaveValue("");
    await expect(page.getByRole("status").filter({ hasText: "正在整理 1 条记录" })).toBeVisible();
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
    await expect(page.getByRole("region", { name: "客户记录" })).toBeVisible();
    await expect(page.getByRole("region", { name: "展会公共记录" })).toHaveCount(0);
    await nav.getByRole("link", { name: "记录" }).click();
    await expect(page.getByRole("region", { name: "客户记录" })).toHaveCount(0);
    await page.getByLabel("展会交流原文").fill("展会笔记：午休时间");
    await page.getByRole("button", { name: "保存到展会记录" }).click();
    await page.getByLabel("第 1 条记录归属").selectOption("note");
    await page.getByRole("button", { name: "确认记录归属" }).click();
    await expect(page.getByText("已保留为展会笔记")).toBeVisible();
    await page.getByLabel("展会交流原文").fill("John 来自法国，需要 500 个棉布袋。");
    await page.getByRole("button", { name: "保存到展会记录" }).click();
    await page.reload();
    await expect(
      page.getByRole("region", { name: "展会公共记录" }).getByRole("article"),
    ).toHaveCount(2);
    await page.getByLabel("第 2 条记录归属").selectOption("new");
    await page.getByRole("button", { name: "确认记录归属" }).click();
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
    const leadUrl = page.url();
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
    const customerList = page.getByRole("region", { name: "客户记录" });
    const customerRows = customerList
      .getByRole("row")
      .filter({ has: page.getByRole("button", { name: "删除" }) });
    await expect(customerRows).toHaveCount(2);
    await expect(customerList.getByRole("row", { name: /John/ })).toContainText("已确认");
    await expect(customerList.getByRole("textbox")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await nav.getByRole("link", { name: "记录" }).click();
    await page.getByLabel("展会交流原文").fill("他把数量改成 800 个");
    await page.getByRole("button", { name: "保存到展会记录" }).click();
    await page.reload();
    await page.getByLabel("第 3 条记录归属").selectOption(leadUrl.split("/").at(-1)!);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page
      .getByRole("region", { name: "展会公共记录" })
      .screenshot({ path: "../../artifacts/m3-public-mobile.png" });
    await page.getByRole("button", { name: "确认记录归属" }).click();
    await expect(page).toHaveURL(leadUrl);
    // EA-18 去掉了“相对已确认资料的变更”列表：直接看数量已更新、改过的标“你改过”之外的字段保留。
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
    await page.getByRole("link", { name: "客户列表" }).click();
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
    await page.getByRole("button", { name: "导出已确认客户" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("confirmed-leads.xlsx");
    await download.saveAs(path.join(root, "artifacts/m2-confirmed-test.xlsx"));
    await page.goto(leadUrl);
    await page.getByRole("button", { name: "删除客户", exact: true }).click();
    await page.getByRole("button", { name: "确定删除" }).click();
    await expect(page).toHaveURL(/\/leads$/);
    await expect(page.getByRole("region", { name: "客户记录" })).not.toContainText("John");
    await page.getByRole("button", { name: "新建客户" }).click();
    await page.getByLabel("刚才聊了什么？").waitFor();
    await page.getByRole("link", { name: "客户列表" }).click();
    const records = page
      .getByRole("region", { name: "客户记录" })
      .getByRole("row")
      .filter({ has: page.getByRole("button", { name: "删除" }) });
    await expect(records).toHaveCount(2);
    await records.first().getByRole("button", { name: "删除" }).click();
    await page
      .getByRole("region", { name: "客户记录" })
      .getByRole("button", { name: "确定删除" })
      .click();
    await expect(records).toHaveCount(1);
  } finally {
    // 先删团队再删账号（见 support/cleanup-users.ts）；失败会让测试失败。
    cleanupTestUsers([user.id]);
  }
});

import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";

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
    await page.getByLabel("展会名称").fill("文字闭环测试展");
    await page.getByRole("button", { name: "创建展会" }).click();
    await page.getByRole("link", { name: "新建客户" }).click();
    await page.getByLabel("第一条交流原文").fill("失败测试：这段原文需要保存。");
    await page.getByRole("button", { name: "保存客户并整理" }).click();
    await expect(page.getByText("AI 服务尚未配置，原文已保存。配置完成后可重试。")).toBeVisible();
    await page.reload();
    await expect(page.locator(".source-text")).toContainText("这段原文需要保存");
    await page.getByRole("button", { name: "整理 / 重试" }).click();
    await expect(page.getByText("AI 服务尚未配置，原文已保存。配置完成后可重试。")).toBeVisible();
    await page.getByRole("link", { name: "返回展会" }).click();
    await expect(page.getByRole("navigation", { name: "展会功能" })).toBeVisible();
    await expect(page.getByRole("region", { name: "展会公共记录" })).toHaveCount(0);
    await page.getByRole("link", { name: "展会随手记" }).click();
    await expect(page.getByRole("region", { name: "客户记录" })).toHaveCount(0);
    await page.route("**/image-recognition", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          status: "succeeded",
          original_text: "City: Paris",
          localized_text: "城市：巴黎",
          localization_status: "succeeded",
        }),
      });
    });
    await page.getByLabel("拍照或选择名片、手写笔记图片").setInputFiles({
      name: "handwriting.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/4V8AAAAASUVORK5CYII=",
        "base64",
      ),
    });
    await expect(page.getByLabel("展会交流原文")).toHaveValue("城市：巴黎");
    await page.getByText("查看图片原始识别文字").click();
    await expect(page.getByText("City: Paris")).toBeVisible();
    await page.unroute("**/image-recognition");
    await page.getByRole("button", { name: "保存到展会记录" }).click();
    await page.getByLabel("第 1 条记录归属").selectOption("note");
    await page.getByRole("button", { name: "确认记录归属" }).click();
    await expect(page.getByText("已保留为展会笔记")).toBeVisible();
    await page.getByLabel("展会交流原文").fill("John 来自法国，需要 500 个棉布袋。");
    await page.getByRole("button", { name: "保存到展会记录" }).click();
    await page.reload();
    await expect(page.locator(".public-entry")).toHaveCount(2);
    await page.getByLabel("第 2 条记录归属").selectOption("new");
    await page.getByRole("button", { name: "确认记录归属" }).click();
    await page.getByRole("button", { name: "整理 / 重试" }).click();
    await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("John");
    await page.getByLabel("数量", { exact: true }).fill("600 个");
    await page.getByRole("button", { name: "仅保存草稿" }).click();
    await page.reload();
    await expect(page.getByLabel("数量", { exact: true })).toHaveValue("600 个");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: "../../artifacts/m2-draft-mobile.png", fullPage: true });
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    await expect(page.getByRole("heading", { name: "已确认资料" })).toBeVisible();
    await page.reload();
    await expect(page.locator(".lead-values")).toContainText("600 个");
    await page.getByRole("button", { name: "编辑已确认资料" }).click();
    await page.getByLabel("备注", { exact: true }).fill("回访确认");
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    await expect(page.getByRole("heading", { name: "已确认资料" })).toBeVisible();
    const leadUrl = page.url();
    await page.getByRole("link", { name: "返回展会" }).click();
    const customerList = page.getByRole("region", { name: "客户记录" });
    await expect(customerList.locator("tbody tr")).toHaveCount(2);
    await expect(customerList.getByRole("row", { name: /John/ })).toContainText("已确认");
    await expect(customerList.getByRole("navigation", { name: "客户记录分页" })).toContainText(
      "共 2 条",
    );
    await customerList.getByRole("textbox", { name: "搜索客户" }).fill("John");
    await customerList.getByRole("button", { name: "搜索", exact: true }).click();
    await expect(customerList.locator("tbody tr")).toHaveCount(1);
    await customerList.getByRole("textbox", { name: "搜索客户" }).fill("不存在的公司");
    await customerList.getByRole("button", { name: "搜索", exact: true }).click();
    await expect(customerList.getByText("没有匹配的客户记录。")).toBeVisible();
    await customerList.getByRole("button", { name: "清除搜索" }).click();
    await expect(customerList.locator("tbody tr")).toHaveCount(2);
    let sampleLead: Record<string, unknown> | null = null;
    await page.route("**/api/v1/exhibitions/*/leads?*", async (route) => {
      const offset = Number(new URL(route.request().url()).searchParams.get("offset"));
      if (!sampleLead) {
        const response = await route.fetch();
        sampleLead = (await response.json()).items[0] as Record<string, unknown>;
      }
      const items =
        offset === 20
          ? [{ ...sampleLead, id: randomUUID(), confirmed_data: { company: "第二页测试公司" } }]
          : Array.from({ length: 20 }, () => ({ ...sampleLead, id: randomUUID() }));
      await route.fulfill({ json: { items, total: 21, next_offset: offset === 20 ? null : 20 } });
    });
    await page.reload();
    await expect(customerList.getByRole("button", { name: "第 2 页" })).toBeVisible();
    await customerList.getByRole("button", { name: "第 2 页" }).click();
    await expect(customerList).toContainText("第二页测试公司");
    await expect(customerList.getByText("共 21 条，第 2 / 2 页")).toBeVisible();
    await page.unroute("**/api/v1/exhibitions/*/leads?*");
    await page.reload();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.getByRole("link", { name: "展会随手记" }).click();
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
    await page.getByRole("button", { name: "整理 / 重试" }).click();
    await expect(page.getByLabel("变更对照")).toContainText("600 个 → 800 个");
    await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("John");
    await expect(page.getByLabel("备注", { exact: true })).toHaveValue("回访确认");
    await page.screenshot({ path: "../../artifacts/m3-history-mobile.png", fullPage: true });
    const stale = await page.context().newPage();
    await stale.goto(leadUrl);
    await stale.getByLabel("备注", { exact: true }).fill("旧页面的未保存备注");
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    await expect(page.getByRole("heading", { name: "已确认资料" })).toBeVisible();
    await stale.getByRole("button", { name: "确认保存", exact: true }).click();
    await expect(stale.getByRole("alert").filter({ hasText: "草稿已变化" })).toBeVisible();
    await expect(stale.getByLabel("备注", { exact: true })).toHaveValue("旧页面的未保存备注");
    await stale.reload();
    await expect(stale.locator(".lead-values")).toContainText("800 个");
    await stale.close();
    await page.getByRole("link", { name: "返回展会" }).click();
    await page.getByRole("button", { name: "退出登录" }).click();
    await page.goto(leadUrl);
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(page).toHaveURL(leadUrl);
    await expect(page.locator(".history-message")).toHaveCount(2);
    await expect(page.locator(".lead-values")).toContainText("800 个");
    await page.getByRole("link", { name: "返回展会" }).click();
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出已确认客户" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("confirmed-leads.xlsx");
    await download.saveAs(path.join(root, "artifacts/m2-confirmed-test.xlsx"));
    await page.goto(leadUrl);
    await page.getByRole("button", { name: "删除客户", exact: true }).click();
    await page.getByRole("button", { name: "确定删除" }).click();
    await expect(page).toHaveURL(/\/exhibitions\/[0-9a-f-]+$/);
    await expect(page.getByRole("region", { name: "客户记录" })).not.toContainText("John");
    await page.getByRole("link", { name: "新建客户" }).click();
    await page.getByLabel("第一条交流原文").waitFor();
    await page.getByRole("link", { name: "← 返回客户列表", exact: true }).click();
    const records = page
      .getByRole("region", { name: "客户记录" })
      .locator(".lead-record-list > tr");
    await expect(records).toHaveCount(1);
    await records.first().getByRole("button", { name: "删除" }).click();
    await page
      .getByRole("region", { name: "客户记录" })
      .getByRole("button", { name: "确定删除" })
      .click();
    await expect(records).toHaveCount(0);
  } finally {
    const cleaned = await request.delete(`${status.API_URL}/auth/v1/admin/users/${user.id}`, {
      headers: admin,
    });
    expect(cleaned.ok()).toBeTruthy();
  }
});

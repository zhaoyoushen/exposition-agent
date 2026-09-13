import { expect, test } from "@playwright/test";

test("浏览器收到真实 Python 响应，重复检查产生新请求", async ({ page }) => {
  await page.goto("/dev/health");
  await page.getByRole("button", { name: "检查连接" }).click();
  await expect(page.getByRole("status")).toHaveText("后端连接成功");
  await expect(page.getByText("Exhibition Leads API", { exact: true })).toBeVisible();
  const requestId = await page.locator("dd").last().textContent();
  await page.getByRole("button", { name: "重新检查" }).click();
  await expect(page.getByRole("status")).toHaveText("后端连接成功");
  await expect(page.locator("dd").last()).not.toHaveText(requestId!);
});

test("网络失败时显示错误，恢复后可重新检查", async ({ page }) => {
  await page.goto("/dev/health");
  // 此用例明确模拟传输中断；真实后端停止的验收另做并记录。
  await page.route("**/api/v1/health", (route) => route.abort("failed"));
  await page.getByRole("button", { name: "检查连接" }).click();
  await expect(page.getByRole("region", { name: "服务连接" }).getByRole("alert")).toContainText(
    "暂时无法连接后端",
  );
  await page.unroute("**/api/v1/health");
  await page.getByRole("button", { name: "重新检查" }).click();
  await expect(page.getByRole("status")).toHaveText("后端连接成功");
});

test("手机宽度下联调页面无横向溢出且能操作", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/dev/health");
  await page.getByRole("button", { name: "检查连接" }).click();
  await expect(page.getByRole("status")).toHaveText("后端连接成功");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
});

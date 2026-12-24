import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { cleanupTestUsers } from "./support/cleanup-users";
import { stackStatus } from "./support/invite-stack";
import { requireSameStack } from "./support/isolated-stack";

/*
 * QA EA-QA-23：带 NUL（U+0000）的记录在手机队列里，联网后能上传（服务器去掉 NUL），不会一直重试到过期丢失。
 * 真实后端 + 隔离测试栈（playwright.workflow.config.ts，栈保护见 tests/support/isolated-stack.ts）。
 * 数据都是虚构的。
 */
test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires explicit local Supabase opt-in");

test("离线存下带 NUL 的记录，联网后上传成功，服务器存的文字没有 NUL", async ({
  page,
  context,
  request,
}) => {
  test.setTimeout(120_000);
  const status = stackStatus();
  requireSameStack(status);
  const admin = {
    apikey: status.SERVICE_ROLE_KEY,
    Authorization: `Bearer ${status.SERVICE_ROLE_KEY}`,
  };
  const email = `queue-nul-${randomUUID()}@example.test`;
  const password = `${randomUUID()}Aa1!`;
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
    await page.getByRole("link", { name: "新建展会" }).click();
    await page.getByLabel("展会名称").fill("NUL 测试展");
    await page.getByRole("button", { name: "创建展会" }).click();
    const nav = page.getByRole("navigation", { name: "主导航" });
    await nav.getByRole("link", { name: "记录" }).click();
    await page.getByRole("button", { name: /打字记录/ }).click();

    // 离线时存下：这条记录留在手机队列里，带着 NUL。
    await context.setOffline(true);
    await page.getByLabel("记录内容").fill("Mila\u0000 要 300 个样品袋");
    expect(await page.getByLabel("记录内容").inputValue()).toContain("\u0000");
    await page.getByRole("button", { name: "存下来" }).click();
    await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();

    // 联网后上传：请求里有 NUL（\u0000 转义），服务器接受，返回的文字没有 NUL。
    const upload = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        /\/api\/v1\/conversations\/[^/]+\/messages$/.test(response.url()),
      { timeout: 60_000 },
    );
    await context.setOffline(false);
    const response = await upload;
    expect(response.request().postData()).toContain("\\u0000");
    expect(response.status()).toBeLessThan(300);
    const saved = (await response.json()) as { content: string };
    expect(saved.content).toBe("Mila 要 300 个样品袋");
  } finally {
    cleanupTestUsers([user.id]);
  }
});

import { expect, test, type APIRequestContext } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { cleanupTestUsers } from "./support/cleanup-users";
import { withApiUrl } from "./support/status-api-url";

// 显式 opt-in：这些测试只面向本机服务，不允许对云端用户执行创建/清理。
test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires local Supabase");

async function mailLink(request: APIRequestContext, email: string, subject: string) {
  let id = "";
  await expect
    .poll(
      async () => {
        const result = await request.get("http://127.0.0.1:54324/api/v1/messages");
        const data = await result.json();
        const mail = data.messages.find(
          (item: { ID: string; To: { Address: string }[]; Subject: string }) =>
            item.To.some((to) => to.Address === email) &&
            item.Subject.toLowerCase().includes(subject),
        );
        id = mail?.ID || "";
        return !!id;
      },
      { timeout: 20_000 },
    )
    .toBe(true);
  const content = await (await request.get(`http://127.0.0.1:54324/api/v1/message/${id}`)).json();
  const match = content.HTML.match(/href="([^"]*\/auth\/v1\/verify[^\"]*)"/);
  if (!match) throw new Error("Verification link not found in local test mail");
  return match[1].replaceAll("&amp;", "&");
}

test("真实注册邮件、展会保存、重新登录、密码恢复和窄屏工作区", async ({ page, request }) => {
  const email = `browser-${randomUUID()}@example.test`;
  const password = `${randomUUID()}Aa1!`;
  const newPassword = `${randomUUID()}Bb2!`;
  const root = path.resolve(__dirname, "../../..");
  const cli = path.join(root, "node_modules/supabase/dist/supabase.js");
  const status = withApiUrl(
    JSON.parse(
      execFileSync(process.execPath, [cli, "status", "-o", "json"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }),
    ),
  );
  expect(status.API_URL).toBe("http://127.0.0.1:54321");
  let userId: string | undefined;
  try {
    await page.goto("/register");
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByRole("button", { name: "注册", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("验证邮件已发送");
    await page.goto(await mailLink(request, email, "confirm"));
    await expect(page).toHaveURL(/\/record$/, { timeout: 20_000 });
    const token = await (
      await request.post(`${status.API_URL}/auth/v1/token?grant_type=password`, {
        headers: { apikey: status.ANON_KEY },
        data: { email, password },
      })
    ).json();
    userId = token.user.id;
    // 新账号没有展会：记录页提示先建展会（EA-16 外壳），新建后回到记录页。
    await page.getByRole("link", { name: "新建展会" }).click();
    await page.getByLabel("展会名称").fill("巴黎学习展");
    await page.getByLabel("开始日期").fill("2026-09-12");
    await page.getByLabel("结束日期").fill("2026-09-15");
    await page.getByRole("button", { name: "创建展会" }).click();
    await expect(page).toHaveURL(/\/record$/);
    await expect(page.getByRole("button", { name: /^当前展会：巴黎学习展，/ })).toBeVisible();
    const nav = page.getByRole("navigation", { name: "主导航" });
    await nav.getByRole("link", { name: "我的" }).click();
    await page.getByRole("link", { name: "当前展会设置" }).click();
    await page.getByLabel("默认负责人").fill("Marie");
    await page.getByRole("button", { name: "保存设置" }).click();
    await expect(page.getByRole("status").filter({ hasText: "展会设置已保存" })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("默认负责人")).toHaveValue("Marie");
    await page.getByRole("link", { name: "我的展会" }).click();
    await nav.getByRole("link", { name: "我的" }).click();
    // EA-20：公司背景与术语是“我的”里的入口，点进去是单独的编辑页（PATCH /team 带 request_id）。
    await page.getByRole("link", { name: "公司背景与术语" }).click();
    await page.getByLabel("公司介绍").fill("出口棉布袋");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "已保存" })).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("公司介绍")).toHaveValue("出口棉布袋");
    await page.getByRole("link", { name: "返回我的" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: "../../artifacts/m1-workspace-mobile.png", fullPage: true });
    await page.getByRole("button", { name: "退出登录" }).click();
    await expect(page).toHaveURL(/\/login$/);
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(password);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    // 当前展会保存在服务器（member_preferences），重新登录后仍是上次的展会。
    await expect(page).toHaveURL(/\/record$/);
    await expect(page.getByRole("button", { name: /^当前展会：巴黎学习展，/ })).toBeVisible();
    // EA-20：公司背景与术语在“我的”的入口后面，不再是“我的”页里的表单。
    await nav.getByRole("link", { name: "我的" }).click();
    await page.getByRole("link", { name: "公司背景与术语" }).click();
    await expect(page.getByLabel("公司介绍")).toHaveValue("出口棉布袋");
    await page.getByRole("link", { name: "返回我的" }).click();
    await page.getByRole("button", { name: "退出登录" }).click();
    await page.goto("/forgot-password");
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByRole("button", { name: "发送重置邮件" }).click();
    await expect(page.getByRole("status")).toContainText("重置邮件");
    await page.goto(await mailLink(request, email, "reset"));
    await page.getByLabel("新密码").fill(newPassword);
    await page.getByRole("button", { name: "更新密码" }).click();
    await expect(page.getByRole("status")).toContainText("密码已更新");
    await page.goto("/login");
    await page.getByLabel("邮箱", { exact: true }).fill(email);
    await page.getByLabel("密码", { exact: true }).fill(newPassword);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await expect(page).toHaveURL(/\/record$/);
  } finally {
    // 先删团队再删账号（见 support/cleanup-users.ts）；失败会让测试失败。
    if (userId) cleanupTestUsers([userId]);
  }
});

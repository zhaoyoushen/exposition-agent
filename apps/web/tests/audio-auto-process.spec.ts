import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { cleanupTestUsers } from "./support/cleanup-users";
import { createEmptyLead } from "./support/empty-lead";

test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires local Supabase Auth and AI double");
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

test("客户录音保存后自动整理一次，原文与草稿均可刷新恢复", async ({ page, request }) => {
  const root = path.resolve(__dirname, "../../..");
  const local = JSON.parse(
    execFileSync(
      process.execPath,
      [path.join(root, "node_modules/supabase/dist/supabase.js"), "status", "-o", "json"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ),
  );
  const admin = {
    apikey: local.SERVICE_ROLE_KEY,
    Authorization: `Bearer ${local.SERVICE_ROLE_KEY}`,
  };
  const email = `audio-process-${randomUUID()}@example.test`;
  const password = `${randomUUID()}Aa1!`;
  const created = await request.post(`${local.API_URL}/auth/v1/admin/users`, {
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
    await page.getByLabel("展会名称").fill("录音自动整理验证");
    await page.getByRole("button", { name: "创建展会" }).click();
    // 等新建展会完成、离开新建页，再经接口读展会。
    await expect(page).not.toHaveURL(/\/new$/);
    await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
    // EA-19：客户列表没有“新建客户”按钮（PO），经接口建一位空客户再用 URL 打开客户页。
    const leadId = await createEmptyLead(request, local, email, password);
    await page.goto(`/leads/${leadId}`);
    const audio = page.getByRole("region", { name: "录音" });
    await page.route("**/api/v1/conversations/*/transient-transcription?stream=true", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: `data: ${JSON.stringify({ status: "succeeded", original_text: "John 来自法国，需要 500 个棉布袋。" })}\n\n`,
      }),
    );
    let processCalls = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/process$/.test(request.url())) processCalls++;
    });
    await audio.getByRole("button", { name: "开始录音" }).click();
    await expect(audio.getByRole("status")).toContainText("正在录音 00:01");
    await audio.getByRole("button", { name: "停止录音" }).click();
    await expect(audio.getByLabel("核对转写文字")).toHaveValue(
      "John 来自法国，需要 500 个棉布袋。",
    );
    await audio.getByRole("button", { name: "保存核对文字到会话" }).click();
    await expect(audio.getByText("文字已保存，会在后台自动整理，不用等。")).toBeVisible();
    // EA-05：保存记录时服务器登记后台整理，页面轮询到结果；前端不再调用整理接口。
    await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("John", {
      timeout: 20_000,
    });
    expect(processCalls).toBe(0);
    await page.reload();
    await expect(page.getByRole("article", { name: "第 1 条记录" })).toContainText("John 来自法国");
    await expect(page.getByLabel("联系人", { exact: true })).toHaveValue("John");
  } finally {
    // 先删团队再删账号（见 support/cleanup-users.ts）；失败会让测试失败。
    cleanupTestUsers([user.id]);
  }
});

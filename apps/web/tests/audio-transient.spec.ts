import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";

test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires local Supabase Auth");
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

test("客户录音一次性转写，失败可重录，核对文字保存后刷新可见", async ({ page, request }) => {
  const root = path.resolve(__dirname, "../../..");
  const status = JSON.parse(
    execFileSync(
      process.execPath,
      [path.join(root, "node_modules/supabase/dist/supabase.js"), "status", "-o", "json"],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ),
  );
  expect(status.API_URL).toBe("http://127.0.0.1:54321");
  const admin = {
    apikey: status.SERVICE_ROLE_KEY,
    Authorization: `Bearer ${status.SERVICE_ROLE_KEY}`,
  };
  const email = `audio-upload-${randomUUID()}@example.test`;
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
    // 新账号没有展会：记录页提示先建展会（EA-16 外壳），新建后回到记录页。
    await page.getByRole("link", { name: "新建展会" }).click();
    await page.getByLabel("展会名称").fill("一次性录音测试");
    await page.getByRole("button", { name: "创建展会" }).click();
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("link", { name: "客户" })
      .click();
    await page.getByRole("button", { name: "新建客户" }).click();
    await expect(page).toHaveURL(/\/leads\/[0-9a-f-]+$/);
    await page.getByLabel("刚才聊了什么？").waitFor();
    const panel = page.getByRole("region", { name: "录音" });
    let calls = 0;
    let processCalls = 0;
    await page.route("**/api/v1/messages/*/process", async (route) => {
      processCalls++;
      await route.fulfill({
        json: { id: randomUUID(), status: "failed", error_code: "EXTRACTION_FAILED" },
      });
    });
    await page.route(
      "**/api/v1/conversations/*/transient-transcription?stream=true",
      async (route) => {
        calls++;
        expect(route.request().method()).toBe("POST");
        expect(route.request().headers()["content-type"]).toMatch(/^audio\/(webm|mp4|ogg)/);
        const events =
          calls === 1
            ? [
                { status: "partial", text: "未完成" },
                { status: "failed", original_text: null, error_code: "TRANSCRIPTION_UNAVAILABLE" },
              ]
            : [
                { status: "partial", text: "John 要棉布" },
                { status: "succeeded", original_text: "John 要棉布袋。" },
              ];
        await route.fulfill({
          contentType: "text/event-stream",
          body: events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
        });
      },
    );
    await panel.getByRole("button", { name: "开始录音" }).click();
    await expect(panel.getByRole("status")).toContainText("正在录音 00:01");
    await panel.getByRole("button", { name: "停止录音" }).click();
    await expect(panel.getByRole("alert")).toContainText("录音未保存");
    await expect(panel.getByRole("button", { name: "开始录音" })).toBeEnabled();
    await panel.getByRole("button", { name: "开始录音" }).click();
    await expect(panel.getByRole("status")).toContainText("正在录音 00:01");
    await panel.getByRole("button", { name: "停止录音" }).click();
    await expect(panel.getByLabel("核对转写文字")).toHaveValue("John 要棉布袋。");
    await panel.getByLabel("核对转写文字").fill("John 要有机棉袋。");
    await panel.getByRole("button", { name: "保存核对文字到会话" }).click();
    await expect(panel.getByText("核对文字已保存到会话，原录音没有保留。")).toBeVisible();
    await expect(
      panel.getByText("文字已保存，但自动整理未完成。请在下方点“整理 / 重试”。"),
    ).toBeVisible();
    expect(processCalls).toBe(1);
    await page.getByRole("button", { name: "整理 / 重试" }).click();
    expect(processCalls).toBe(2);
    await page.reload();
    await expect(page.getByText("John 要有机棉袋。", { exact: true })).toBeVisible();
    expect(calls).toBe(2);
    await expect(panel.getByLabel("录音回听")).toHaveCount(0);
    await expect(panel.getByRole("link", { name: "下载录音备份" })).toHaveCount(0);
    await page.getByRole("link", { name: "客户列表" }).click();
    await page
      .getByRole("navigation", { name: "主导航" })
      .getByRole("link", { name: "记录" })
      .click();
    const publicPanel = page.getByRole("region", { name: "展会公共记录" });
    await publicPanel.getByLabel("展会交流原文").fill("暂记：展台有人问样品。");
    await publicPanel.getByRole("button", { name: "保存到展会记录" }).click();
    const entry = publicPanel.getByText("暂记：展台有人问样品。", { exact: true });
    await expect(entry).toBeVisible();
    await publicPanel.getByRole("button", { name: "删除这条记录" }).click();
    await publicPanel.getByRole("button", { name: "确认删除记录" }).click();
    await expect(entry).toHaveCount(0);
    await page.reload();
    await expect(entry).toHaveCount(0);
  } finally {
    const cleaned = await request.delete(`${status.API_URL}/auth/v1/admin/users/${user.id}`, {
      headers: admin,
    });
    expect(cleaned.ok()).toBeTruthy();
  }
});

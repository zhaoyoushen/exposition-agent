import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { cleanupTestUsers } from "./support/cleanup-users";
import { createEmptyLead } from "./support/empty-lead";
import { withApiUrl } from "./support/status-api-url";

test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires local Supabase Auth");
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

test("补充一条的录音存进手机，转写暂时失败后自动再试，成功后进客户；打字记录进待处理", async ({
  page,
  request,
}) => {
  const root = path.resolve(__dirname, "../../..");
  const status = withApiUrl(
    JSON.parse(
      execFileSync(
        process.execPath,
        [path.join(root, "node_modules/supabase/dist/supabase.js"), "status", "-o", "json"],
        { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      ),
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
    // 等新建展会完成、离开新建页，再经接口读展会。
    await expect(page).not.toHaveURL(/\/new$/);
    await expect(page.getByRole("navigation", { name: "主导航" })).toBeVisible();
    // EA-19：客户列表没有“新建客户”按钮（PO），经接口建一位空客户再用 URL 打开客户页。
    const leadId = await createEmptyLead(request, status, email, password);
    await page.goto(`/leads/${leadId}`);
    let calls = 0;
    let processCalls = 0;
    // EA-05：保存记录后前端不再调用整理接口（服务器在后台整理）；有调用就算错。
    await page.route("**/api/v1/**/process", async (route) => {
      processCalls++;
      await route.abort();
    });
    // EA-08：同步引擎用一次性转写（非流式）。第一次转写服务暂时不可用：录音留在手机上，稍后自动再试；
    // 第二次成功后，文字和删录音在同一个事务里写进手机，再提交到这位客户（服务器不保存录音）。
    await page.route("**/api/v1/conversations/*/transient-transcription", async (route) => {
      calls++;
      expect(route.request().method()).toBe("POST");
      expect(route.request().headers()["content-type"]).toMatch(/^audio\/(webm|mp4|ogg)/);
      await route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(
          calls === 1
            ? { status: "failed", original_text: null, error_code: "TRANSCRIPTION_UNAVAILABLE" }
            : { status: "succeeded", original_text: "John 要棉布袋。" },
        ),
      });
    });
    await page.getByRole("button", { name: "录音", exact: true }).click();
    await page.getByRole("button", { name: "知道了，开始录音" }).click();
    const recording = page.getByRole("dialog", { name: "正在录音" });
    await expect(recording.getByText("00:01")).toBeVisible({ timeout: 10_000 });
    await recording.getByRole("button", { name: "说完了" }).click();
    await expect(page.getByText("已存到手机，联网后自动补充给这位客户。")).toBeVisible();
    // 第一次失败后退避 5 秒再试（同步引擎），成功后这条记录出现在客户里。
    await expect(page.getByText("John 要棉布袋。", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    expect(calls).toBe(2);
    expect(processCalls).toBe(0);
    await page.reload();
    await expect(page.getByText("John 要棉布袋。", { exact: true })).toBeVisible();
    await expect(page.getByLabel("录音回听")).toHaveCount(0);
    await expect(page.getByRole("link", { name: "下载录音备份" })).toHaveCount(0);
    // 记录首页打字：存进手机、上传后进“待处理 › 核对文字”。
    const nav = page.getByRole("navigation", { name: "主导航" });
    await page.getByRole("link", { name: "客户列表" }).click();
    await nav.getByRole("link", { name: "记录" }).click();
    await page.getByRole("button", { name: /打字记录/ }).click();
    await page.getByLabel("记录内容").fill("暂记：展台有人问样品。");
    await page.getByRole("button", { name: "存下来" }).click();
    await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
    await nav.getByRole("link", { name: /待处理/ }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    // 待处理只在打开时读一次：上传完成前打开的要刷新。
    await expect(async () => {
      await page.reload();
      await expect(page.getByText("暂记：展台有人问样品。")).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
  } finally {
    // 先删团队再删账号（见 support/cleanup-users.ts）；失败会让测试失败。
    cleanupTestUsers([user.id]);
  }
});

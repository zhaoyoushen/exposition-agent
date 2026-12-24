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

test("补充一条的录音存进手机，联网后转写、补充给这位客户并自动整理一次", async ({
  page,
  request,
}) => {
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
    // EA-08：“补充一条”的录音先存进手机，联网后同步引擎转写（一次性转写，非流式）并直接提交到这位客户
    // （PO Q4），服务器登记后台整理；前端不调用整理接口。
    await page.route("**/api/v1/conversations/*/transient-transcription", (route) =>
      route.fulfill({
        contentType: "application/json",
        body: JSON.stringify({
          status: "succeeded",
          original_text: "John 来自法国，需要 500 个棉布袋。",
        }),
      }),
    );
    let processCalls = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/process$/.test(request.url())) processCalls++;
    });
    await page.getByRole("button", { name: "录音", exact: true }).click();
    // 第一次录音前的数据去向说明（EA-17 验收 8）。
    await page.getByRole("button", { name: "知道了，开始录音" }).click();
    const recording = page.getByRole("dialog", { name: "正在录音" });
    await expect(recording.getByText("00:01")).toBeVisible({ timeout: 10_000 });
    await recording.getByRole("button", { name: "说完了" }).click();
    await expect(page.getByText("已存到手机，联网后自动补充给这位客户。")).toBeVisible();
    await expect(page.getByRole("article", { name: "第 1 条记录" })).toContainText(
      "John 来自法国",
      { timeout: 20_000 },
    );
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

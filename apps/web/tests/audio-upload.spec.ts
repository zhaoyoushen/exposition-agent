import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readFile } from "node:fs/promises";

test.skip(process.env.TEST_LOCAL_SUPABASE !== "1", "Requires local Supabase Storage");
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
});

test("录音上传响应丢失后原标识重试、刷新恢复与鉴权下载", async ({ page, request }) => {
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
  const email = `audio-upload-${randomUUID()}@example.test`,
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
    await page.getByLabel("展会名称").fill("音频上传测试");
    await page.getByRole("button", { name: "创建展会" }).click();
    await page.getByRole("button", { name: "新建客户" }).click();
    await expect(page).toHaveURL(/\/leads\/[0-9a-f-]+$/);
    const panel = page.getByRole("region", { name: "本地录音" });
    await panel.getByRole("button", { name: "开始录音" }).click();
    await expect(panel.getByRole("status")).toContainText("正在录音 00:01");
    await panel.getByRole("button", { name: "停止录音" }).click();
    const localEvent = page.waitForEvent("download");
    await panel.getByRole("link", { name: "下载录音备份" }).click();
    const local = await localEvent;
    const original = await readFile((await local.path())!);
    const paths: string[] = [];
    await page.route("**/api/v1/conversations/*/audio/*", async (route) => {
      paths.push(route.request().url());
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      if (paths.length === 1) await route.abort("failed");
      else await route.fulfill({ response });
    });
    await panel.getByRole("button", { name: "上传录音到当前会话" }).click();
    await expect(panel.getByRole("alert")).toBeVisible();
    await expect(panel.getByLabel("录音回听")).toBeVisible();
    await panel.getByRole("button", { name: "上传录音到当前会话" }).click();
    await expect(panel.getByRole("button", { name: "录音已上传", exact: true })).toBeDisabled();
    expect(paths).toHaveLength(2);
    expect(paths[0]).toBe(paths[1]);
    await page.reload();
    await expect(panel.getByRole("button", { name: "下载已上传录音" })).toHaveCount(1);
    const remoteEvent = page.waitForEvent("download");
    await panel.getByRole("button", { name: "下载已上传录音" }).click();
    const remote = await remoteEvent;
    expect(await readFile((await remote.path())!)).toEqual(original);
    await panel.getByRole("button", { name: "删除录音", exact: true }).click();
    await panel.getByRole("button", { name: "取消删除", exact: true }).click();
    await expect(panel.getByRole("button", { name: "下载已上传录音" })).toHaveCount(1);
    await panel.getByRole("button", { name: "删除录音", exact: true }).click();
    await panel.getByRole("button", { name: "确认删除录音", exact: true }).click();
    await expect(panel.getByRole("button", { name: "下载已上传录音" })).toHaveCount(0);
    await page.reload();
    await expect(panel.getByRole("button", { name: "下载已上传录音" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "保存原文并整理" })).toBeVisible();
  } finally {
    execFileSync("python", ["tests/cleanup_browser_audio.py", user.id], {
      cwd: path.join(root, "backend"),
      stdio: "pipe",
    });
    const cleaned = await request.delete(`${status.API_URL}/auth/v1/admin/users/${user.id}`, {
      headers: admin,
    });
    expect(cleaned.ok()).toBeTruthy();
  }
});

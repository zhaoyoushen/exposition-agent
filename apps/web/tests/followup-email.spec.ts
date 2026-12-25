import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { USER_ID, apiError, json, noHorizontalOverflow, shoot, stub } from "./support/shell-stub";

/*
 * EA-10 英文跟进邮件和发件人资料（states.md §6，样稿 07、12）：替身后端，由 playwright.shell.config.ts 运行。
 * 只验证界面；生成规则见 backend/tests/test_followup_email.py。数据都是虚构的。
 * SCREENSHOTS=1 时把 360×640、390×844 截图写到 docs/ux/screenshots/ea-10/。
 */

const LEAD = "1ead0000-0000-4000-8000-000000000010";
const DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-10");
const EMAIL = {
  to: "lena.vogt@example.com",
  subject: "Follow-up on foldable silicone storage boxes",
  body:
    "Dear Lena Vogt,\n\nIt was a pleasure to meet you at the recent trade show and to talk about " +
    "foldable silicone storage boxes for Nordlicht Haushalt GmbH.\n\nYou are looking for three " +
    "colours, about 2,000 pieces per colour, with your logo on the outer carton. We will send you " +
    "our quotation by March 17.\n\nBest regards,\nWang Xiaoyu\nNordwind Trading\nSales Manager",
  placeholders: [] as string[],
  used_fields: ["contact_name", "company", "product", "requirements", "quantity", "next_action"],
};
const INCOMPLETE = {
  ...EMAIL,
  to: null,
  body: EMAIL.body.replace(/Wang[\s\S]*$/, "[Your Name]\n[Company Name]\n[Your Signature]"),
  placeholders: ["[Your Name]", "[Company Name]", "[Your Signature]"],
};
const FLOW = { recipient: "third_party", name: "DeepSeek", outside_mainland_china: false };

async function open(page: Page, reply: object | "pending" | string, admin = false) {
  const requests: string[] = [];
  await stub(page, (route, method, p) => {
    if (p === "/me")
      return json(route, {
        user_id: USER_ID,
        display_name: "王小雨",
        role: admin ? "admin" : "member",
        membership_epoch: "5e5e0000-0000-4000-8000-000000000001",
        team: { id: "7ea70000-0000-4000-8000-000000000001", name: "展位团队", can_edit: admin },
        data_flow: { transcription: FLOW, extraction: FLOW },
      });
    if (p !== `/leads/${LEAD}/followup-email`) return false;
    requests.push(method);
    if (reply === "pending") return;
    if (typeof reply === "string") return apiError(route, 503, reply, "x");
    return json(route, reply);
  });
  await page.goto(`/leads/${LEAD}/email`);
  return requests;
}

test("完整的草稿：只请求一次，没有提醒块，不横向溢出", async ({ page }) => {
  const requests = await open(page, EMAIL);
  await expect(page.getByText(EMAIL.subject)).toBeVisible();
  await expect(page.getByText("这些资料会发给 DeepSeek 来写草稿。")).toBeVisible();
  await expect(page.getByText(/还差/)).toHaveCount(0);
  await noHorizontalOverflow(page);
  expect(requests).toEqual(["POST"]);
  await shoot(page, DIR, "01-complete");
});

test("缺资料（普通成员）：黄色占位符、提醒块和请管理员填写", async ({ page }) => {
  await open(page, INCOMPLETE);
  await expect(page.getByText("还差 3 项发件人资料")).toBeVisible();
  await expect(page.locator("mark")).toHaveText([
    "[Customer Email]",
    "[Your Name]",
    "[Company Name]",
    "[Your Signature]",
  ]);
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "02-missing-member");
  await shoot(page, DIR, "03-missing-signoff", page.locator("mark").last());
});

test("缺资料（管理员）：两个动作都有，去填写到发件人资料页", async ({ page }) => {
  await open(page, INCOMPLETE, true);
  await expect(page.getByRole("link", { name: "填公司英文名" })).toBeVisible();
  await shoot(page, DIR, "04-missing-admin");
  await page.getByRole("link", { name: "去填写" }).click();
  await expect(page.getByRole("heading", { name: "发件人资料" })).toBeVisible();
});

test("从资料页返回后重新生成", async ({ page }) => {
  const requests = await open(page, INCOMPLETE);
  await page.getByRole("link", { name: "去填写" }).click();
  await expect(page.getByLabel("英文姓名")).toBeVisible();
  await page.goBack();
  await expect(page.getByText("还差 3 项发件人资料")).toBeVisible();
  expect(requests).toHaveLength(2);
});

test("复制全文：剪贴板里是主题、空行和正文", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "剪贴板权限只有 Chromium 能授予");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await open(page, EMAIL);
  await page.getByRole("button", { name: "复制全文" }).click();
  await expect(page.getByText("已复制，可以粘贴到邮箱或微信")).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.replaceAll("\r\n", "\n")).toBe(`Subject: ${EMAIL.subject}\n\n${EMAIL.body}`);
  await shoot(page, DIR, "05-copied");
});

test("复制被拒：选中主题和正文，不含收件人", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });
  await open(page, EMAIL);
  await page.getByRole("button", { name: "复制全文" }).click();
  await expect(page.getByText("没能自动复制，已帮你选中全文，请长按复制。")).toBeVisible();
  const selected = await page.evaluate(() => String(getSelection()));
  expect(selected).toContain(EMAIL.subject);
  expect(selected).toContain("Sales Manager");
  expect(selected).not.toContain(EMAIL.to);
  await shoot(page, DIR, "06-copy-failed");
});

test("正文太长：打开邮箱的同时复制，结果留在操作栏上方", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "剪贴板权限只有 Chromium 能授予");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const long = {
    ...EMAIL,
    body: EMAIL.body.replace("\n\nBest", ` ${"We noted it. ".repeat(120)}\n\nBest`),
  };
  await open(page, long);
  await page.getByRole("button", { name: "用手机邮箱打开" }).click();
  await expect(page.getByText("已经复制好，到邮箱里粘贴。")).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied.replaceAll("\r\n", "\n")).toBe(long.body);
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "13-long-copied");
});

test("正文太长、复制也失败：红色提示", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });
  await open(page, { ...EMAIL, body: `${EMAIL.body}\n${"We noted it. ".repeat(120)}` });
  await page.getByRole("button", { name: "用手机邮箱打开" }).click();
  await expect(page.getByText("点“复制全文”，再到邮箱里粘贴。")).toBeVisible();
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "14-long-copy-failed");
});

test("生成中", async ({ page }) => {
  await open(page, "pending");
  await expect(page.getByText("正在根据已确认资料写草稿，大约 10 秒")).toBeVisible();
  await expect(page.getByRole("button", { name: "复制全文" })).toBeDisabled();
  await shoot(page, DIR, "07-writing");
});

test("生成失败", async ({ page }) => {
  await open(page, "EMAIL_GENERATION_TIMEOUT");
  await expect(page.getByText("AI 服务暂时没响应。客户资料没有任何改动。")).toBeVisible();
  await expect(page.getByRole("button", { name: "复制全文" })).toHaveCount(0);
  await shoot(page, DIR, "08-failed");
});

test("明确拒绝（409）：服务器的原因和“回到客户资料”", async ({ page }) => {
  const reason = "资料确认后才能写跟进邮件，因为邮件只用已确认的内容。";
  await stub(page, (route, _method, p) => {
    if (p !== `/leads/${LEAD}/followup-email`) return false;
    return apiError(route, 409, "LEAD_NOT_CONFIRMED", reason);
  });
  await page.goto(`/leads/${LEAD}/email`);
  await expect(page.getByText(reason)).toBeVisible();
  await expect(page.getByRole("link", { name: "回到客户资料" })).toBeVisible();
  await expect(page.getByRole("button", { name: "再试一次" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "复制全文" })).toHaveCount(0);
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "17-refused");
});

test("“我的”入口和发件人资料页", async ({ page }) => {
  let saved = { sender_name: "", email_signature: "" };
  await stub(page, (route, method, p) => {
    if (p !== "/profile") return false;
    if (method === "PATCH") saved = { ...saved, ...route.request().postDataJSON() };
    return json(route, { name: "王小雨", last_exhibition_id: null, ...saved });
  });
  await page.goto("/me");
  const entry = page.getByRole("link", { name: /发件人资料/ });
  await expect(entry).toContainText("还差 2 项");
  await shoot(page, DIR, "09-me-missing", entry);
  await entry.click();
  await page.getByLabel("英文姓名").waitFor();
  await shoot(page, DIR, "10-sender-empty");
  await page.getByLabel("英文姓名").fill("a".repeat(112));
  await expect(page.getByText("最多 100 个字符，现在多了 12 个。")).toBeVisible();
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "11-sender-over-limit");
  await page.getByLabel("英文姓名").fill("Wang Xiaoyu");
  await page.getByLabel("签名").fill("Sales Manager\n+86 138 0000 0000");
  await page.getByRole("button", { name: "保存" }).click();
  await expect(page.getByText("已保存")).toBeVisible();
  await shoot(page, DIR, "12-sender-saved");
  await page.getByRole("link", { name: "返回我的" }).click();
  await expect(entry).toContainText("Wang Xiaoyu");
});

test("发件人资料页：读取中“保存”禁用，读取失败可以重新读取", async ({ page }) => {
  let mode: "pending" | "fail" = "pending";
  await stub(page, (route, _method, p) => {
    if (p !== "/profile") return false;
    if (mode === "fail") return apiError(route, 503, "UNAVAILABLE", "x");
  });
  await page.goto("/me/sender");
  await expect(page.getByText("正在读取…")).toBeVisible();
  await expect(page.getByRole("button", { name: "保存" })).toBeDisabled();
  await shoot(page, DIR, "15-sender-loading");
  mode = "fail";
  await page.reload();
  await expect(page.getByText("读取不到发件人资料")).toBeVisible();
  await expect(page.getByRole("button", { name: "保存" })).toHaveCount(0);
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "16-sender-load-failed");
});

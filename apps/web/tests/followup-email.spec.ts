import { expect, takeBlockedUrls, test, type Page, type Route } from "./support/test";
import path from "node:path";
import {
  FAIR,
  USER_ID,
  apiError,
  json,
  noHorizontalOverflow,
  shoot,
  stub,
} from "./support/shell-stub";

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

const openMail = (page: Page) => page.getByRole("button", { name: "用手机邮箱打开" }).click();

/**
 * 点按确实要打开邮箱，而且只打开一次：页面跳向的 `mailto:` 在 support/test.ts 里拦下，不会真的打开邮件应用。
 * 网址在这里拆开核对收件人、主题和正文，不调用产品的 `mailtoUrl`，它写错时才看得出来。
 */
async function expectMailOpened(page: Page, email: { subject: string; body?: string }) {
  const urls = await takeBlockedUrls(page);
  expect(urls).toHaveLength(1);
  const [address, query] = urls[0].split("?");
  expect(address).toBe(`mailto:${encodeURIComponent(EMAIL.to)}`);
  const fields = query.split("&").map((field) => field.split("=").map(decodeURIComponent));
  expect(fields).toEqual([
    ["subject", email.subject],
    ...(email.body ? [["body", email.body.replaceAll("\n", "\r\n")]] : []),
  ]);
}

test("用手机邮箱打开：带上收件人、主题和全部正文", async ({ page }) => {
  await open(page, EMAIL);
  await openMail(page);
  await expectMailOpened(page, EMAIL);
  await expect(page.getByText("到邮箱里粘贴")).toHaveCount(0);
});

test("正文太长：打开邮箱的同时复制，结果留在操作栏上方", async ({ page, context, browserName }) => {
  test.skip(browserName !== "chromium", "剪贴板权限只有 Chromium 能授予");
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const long = {
    ...EMAIL,
    body: EMAIL.body.replace("\n\nBest", ` ${"We noted it. ".repeat(120)}\n\nBest`),
  };
  await open(page, long);
  await openMail(page);
  // 太长的正文不带进邮箱，只有收件人和主题。
  await expectMailOpened(page, { subject: EMAIL.subject });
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
  await openMail(page);
  // 太长的正文不带进邮箱，只有收件人和主题。
  await expectMailOpened(page, { subject: EMAIL.subject });
  await expect(page.getByText("点“复制全文”，再到邮箱里粘贴。")).toBeVisible();
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "14-long-copy-failed");
});

test("生成中", async ({ page }) => {
  await open(page, "pending");
  await expect(page.getByText("正在根据已确认资料写草稿，大约 10 秒")).toBeVisible();
  // 16×16 的圆圈在转（offsetWidth 不受旋转影响）。
  const spinner = await page.locator("[data-spinner]").evaluate((el: HTMLElement) => {
    const style = getComputedStyle(el);
    return [el.offsetWidth, el.offsetHeight, style.display, style.animationName];
  });
  expect(spinner).toEqual([16, 16, "block", "spin"]);
  await expect(page.getByRole("button", { name: "复制全文" })).toBeDisabled();
  await shoot(page, DIR, "07-writing");
});

test("生成失败", async ({ page }) => {
  await open(page, "EMAIL_GENERATION_TIMEOUT");
  await expect(page.getByText("AI 服务暂时没响应。客户资料没有任何改动。")).toBeVisible();
  await expect(page.getByRole("button", { name: "复制全文" })).toHaveCount(0);
  await shoot(page, DIR, "08-failed");
});

test("写得太频繁（429）：打开时用失败页；重新生成时原来的草稿还在", async ({ page }) => {
  let limited = true;
  await stub(page, (route, _method, p) => {
    if (p !== `/leads/${LEAD}/followup-email`) return false;
    return limited ? apiError(route, 429, "RATE_LIMITED", "x") : json(route, EMAIL);
  });
  await page.goto(`/leads/${LEAD}/email`);
  await expect(
    page.getByText("写得太频繁了，请过一分钟再试。客户资料没有任何改动。"),
  ).toBeVisible();
  await shoot(page, DIR, "19-too-often");
  limited = false;
  await page.getByRole("button", { name: "再试一次" }).click();
  await expect(page.getByText(EMAIL.subject)).toBeVisible();
  limited = true;
  await page.getByRole("button", { name: "重新生成" }).click();
  await expect(page.getByText("写得太频繁了，请过一分钟再试。")).toBeInViewport({ ratio: 1 });
  await expect(page.getByText(EMAIL.subject)).toBeVisible();
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "20-too-often-draft-kept");
});

const portal = (route: Route) =>
  route.fulfill({ status: 200, contentType: "text/html", body: "<html>Wi-Fi 登录</html>" });

test("回 200 但读不懂（展馆 Wi-Fi 登录页）：第一次生成按失败处理，可以再试", async ({ page }) => {
  let blocked = true;
  await stub(page, (route, _method, p) => {
    if (p !== `/leads/${LEAD}/followup-email`) return false;
    return blocked ? portal(route) : json(route, EMAIL);
  });
  await page.goto(`/leads/${LEAD}/email`);
  await expect(page.getByText("草稿没写出来")).toBeVisible();
  await expect(page.getByText("出了点问题，请刷新页面再试。")).toBeVisible();
  await shoot(page, DIR, "21-unreadable");
  blocked = false;
  await page.getByRole("button", { name: "再试一次" }).click();
  await expect(page.getByText(EMAIL.subject)).toBeVisible();
});

for (const [name, fail, reason, shot] of [
  [
    "没有回应",
    (route: Route) => route.abort(),
    "连接不上，请检查网络后再试一次。",
    "22-regenerate-failed",
  ],
  [
    "模型超时",
    (route: Route) => apiError(route, 503, "EMAIL_GENERATION_TIMEOUT", "x"),
    "AI 服务暂时没响应。",
    "23-regenerate-failed-ai",
  ],
  ["200 但读不懂", portal, "服务暂时不可用，请稍后再试。", "24-regenerate-failed-unreadable"],
] as const)
  test(`重新生成失败（${name}）：原来的草稿还在，红色横幅在按钮上方`, async ({ page }) => {
    let broken = false;
    await stub(page, (route, _method, p) => {
      if (p !== `/leads/${LEAD}/followup-email`) return false;
      return broken ? fail(route) : json(route, EMAIL);
    });
    await page.goto(`/leads/${LEAD}/email`);
    await expect(page.getByText(EMAIL.subject)).toBeVisible();
    broken = true;
    await page.getByRole("button", { name: "重新生成" }).click();
    const bar = page.getByRole("region", { name: "邮件草稿操作" });
    const title = bar.getByText("没能重新生成，原来的草稿还在");
    await expect(title).toBeInViewport({ ratio: 1 });
    await expect(bar.getByText(reason)).toBeInViewport({ ratio: 1 });
    await expect(page.getByText(EMAIL.subject)).toBeVisible();
    await noHorizontalOverflow(page);
    if (shot) await shoot(page, DIR, shot);
    broken = false;
    await bar.getByRole("button", { name: "重新生成" }).click();
    await expect(page.getByText(EMAIL.subject)).toBeVisible();
    await expect(title).toHaveCount(0);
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

const CONFIRMED = {
  id: LEAD,
  exhibition_id: FAIR,
  exhibition_name: "法兰克福春季家居展",
  exhibition_timezone: "Europe/Berlin",
  conversation_id: "c0000000-0000-4000-8000-000000000010",
  version: 1,
  confirmed_data: {
    company: "Nordlicht Haushalt GmbH",
    contact_name: "Lena Vogt",
    product: "硅胶折叠收纳盒",
    quantity: "每色 2000 个",
  },
  recorder_name: "陈一",
  can_delete: false,
  first_captured_at: "2026-03-12T09:14:00Z",
  draft: null,
  older_messages_before: null,
  messages: [],
  processing: {
    state: "idle",
    count: 0,
    run_id: null,
    error_code: null,
    failure_kind: null,
    has_pending_draft: false,
  },
};

async function openLead(page: Page, lead: object) {
  await stub(page, (route, _method, p) => {
    if (p === `/leads/${LEAD}`) return json(route, lead);
    if (p === `/leads/${LEAD}/followup-email`) return json(route, EMAIL);
    return false;
  });
  await page.goto(`/leads/${LEAD}`);
  await expect(page.getByRole("heading", { name: "交流原文" })).toBeVisible();
}

const entry = (page: Page) =>
  page
    .getByRole("region", { name: "客户操作" })
    .getByRole("link", { name: "写跟进邮件", exact: true });

test("客户详情：已确认的客户底部固定“写跟进邮件”，不是录入人也能用，点了打开草稿", async ({
  page,
}) => {
  await openLead(page, CONFIRMED);
  await expect(entry(page)).toBeInViewport({ ratio: 1 });
  await noHorizontalOverflow(page);
  await shoot(page, DIR, "18-lead-detail-entry");
  await entry(page).click();
  await expect(page.getByText(EMAIL.subject)).toBeVisible();
  await page.getByRole("link", { name: "返回这位客户" }).click();
  await expect(entry(page)).toBeVisible();
});

for (const [state, count] of [
  ["processing", 1],
  ["failed", 1],
] as const)
  test(`客户详情：补充的记录 ${state} 时按钮照常在`, async ({ page }) => {
    await openLead(page, {
      ...CONFIRMED,
      processing: { ...CONFIRMED.processing, state, count },
    });
    await expect(entry(page)).toBeInViewport({ ratio: 1 });
  });

test("客户详情：还没确认过的客户没有“写跟进邮件”", async ({ page }) => {
  await openLead(page, { ...CONFIRMED, version: 0, confirmed_data: null });
  await expect(page.getByRole("heading", { name: "等待整理结果" })).toBeVisible();
  await expect(page.getByText("写跟进邮件")).toHaveCount(0);
});

test("核对页（已确认又有新的待确认草稿）没有“写跟进邮件”", async ({ page }) => {
  await openLead(page, {
    ...CONFIRMED,
    draft: {
      id: "d0000000-0000-4000-8000-000000000010",
      revision: 1,
      base_version: 1,
      status: "pending",
      candidate_data: CONFIRMED.confirmed_data,
      ai_candidate_data: CONFIRMED.confirmed_data,
      included_message_ids: [],
      can_edit: true,
      can_confirm: true,
    },
  });
  await expect(page.getByRole("button", { name: "确认客户资料" })).toBeVisible();
  await expect(page.getByText("写跟进邮件")).toHaveCount(0);
});

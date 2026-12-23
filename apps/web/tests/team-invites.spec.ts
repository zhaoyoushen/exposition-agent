import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import {
  addCustomer,
  api,
  createUser,
  linkFor,
  me,
  memberRow,
  newInvite,
  requireLocalStack,
  signInToRecord,
  teamWithMember,
  testEmail,
  testPassword,
  mailFor,
} from "./support/invite-stack";

/*
 * EA-03 链接邀请与成员管理的端到端测试（QA EA-QA-09A 编写，EA-QA-12 按 EA-03b 的确认步骤更新）。
 * 用 playwright.invites.config.ts 运行；真实后端、本机 Supabase 和 Mailpit，前提见 support/invite-stack.ts。
 * 每个用例自己建账号，互不依赖。
 */
requireLocalStack();

test("管理员生成邀请链接：只显示一次，重开面板和刷新后都拿不回令牌", async ({ page, request }) => {
  const admin = await createUser(request, "gen");
  await signInToRecord(page, admin);
  await page.goto("/team");
  await page.getByRole("button", { name: "邀请同事加入" }).click();
  const responses: string[] = [];
  page.on("response", async (r) => {
    if (r.url().includes("/api/v1/team/invite") && r.request().method() === "GET")
      responses.push(await r.text());
  });
  await page.getByRole("button", { name: "生成邀请链接" }).click();
  const created = page.getByRole("dialog", { name: "邀请链接已生成" });
  await expect(created).toContainText("请现在复制，之后无法再查看。");
  await expect(created).toContainText("需要再发时只能重新生成，旧链接会失效。");
  const text = await created.innerText();
  const token = decodeURIComponent(/\/join#t=([A-Za-z0-9_%-]+)/.exec(text)?.[1] ?? "");
  expect(token.length).toBe(43);
  await created.getByRole("button", { name: "关闭" }).click();
  await page.getByRole("button", { name: "邀请同事加入" }).click();
  const again = page.getByRole("dialog", { name: "邀请同事加入" });
  await expect(again).toContainText("现在有一个有效链接");
  await expect(again).toContainText("为了安全，链接生成后不能再查看。");
  expect(await page.content()).not.toContain(token);
  await page.reload();
  await expect(page.getByRole("heading", { name: "团队成员" })).toBeVisible();
  expect(await page.content()).not.toContain(token);
  for (const body of responses) expect(body).not.toContain(token);
  // 令牌不在本地存储里长期保存
  const stored = await page.evaluate(
    () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
  );
  expect(stored).not.toContain(token);
});

test("新用户：未登录看不到团队名 → 注册 → 同一标签页确认邮件 → 确认页 → 加入", async ({
  page,
  request,
  baseURL,
}) => {
  const admin = await createUser(request, "owner");
  await me(request, admin);
  const teamName = `E2E 秘密团队 ${randomUUID().slice(0, 4)}`;
  await api(request, admin, "PATCH", "/team", { name: teamName, request_id: randomUUID() });
  const token = await newInvite(request, admin);
  const seen: string[] = [];
  page.on("request", (r) =>
    seen.push(`${r.method()} ${r.url()} ${r.headers()["referer"] ?? ""} ${r.postData() ?? ""}`),
  );
  await page.goto(linkFor(baseURL!, token));
  // EA-03b：15-14 定稿标题、正文和按钮
  await expect(page.getByRole("heading", { name: "先登录，再加入团队" })).toBeVisible();
  expect(page.url()).not.toContain(token); // 片段已从地址栏去掉
  expect(await page.content()).not.toContain(teamName);
  await expect(
    page.getByText(
      "登录或注册后会回到这一页继续。邀请链接只保留在这个标签页里：换了标签页或关掉了，重新点一次邀请链接就行。",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "登录", exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("pending-invite-token"))).toBe(token);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(token);
  await page.getByRole("link", { name: "还没有账号，先注册" }).click();
  const email = testEmail("new");
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(testPassword());
  await page.getByRole("button", { name: "注册", exact: true }).click();
  // EA-03b 第 21、25 条：从邀请页注册、需要确认邮箱 → 地址是 /join，显示等待页 15-15
  await expect(page.getByRole("heading", { name: "去邮箱确认，再回到这一页" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/join");
  await page.goto((await mailFor(request, email)).link); // 同一标签页打开确认链接
  // EA-03b：先核对、再到确认页，不自动加入；新同事没有个人团队 → 两句版
  await expect(page.getByRole("heading", { name: `加入“${teamName}”？` })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(/个人团队会被删除/)).toHaveCount(0);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible({
    timeout: 30_000,
  });
  expect(await page.evaluate(() => sessionStorage.getItem("pending-invite-token"))).toBeNull();
  // 令牌只出现在预览和接受的请求体里，不在任何 URL 或 Referer 中
  for (const line of seen) {
    const [method, url, referer] = line.split(" ");
    expect(url).not.toContain(token);
    expect(referer ?? "").not.toContain(token);
    if (line.includes(token))
      expect(["POST /api/v1/invites/preview", "POST /api/v1/invites/accept"]).toContain(
        `${method} ${new URL(url).pathname}`,
      );
  }
});

test("新用户在另一个标签页打开确认邮件：令牌丢失时给出粘贴入口", async ({
  browser,
  request,
  baseURL,
}) => {
  const admin = await createUser(request, "owner2");
  await me(request, admin);
  const token = await newInvite(request, admin);
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(linkFor(baseURL!, token));
  await page.getByRole("link", { name: "还没有账号，先注册" }).click();
  const email = testEmail("tab");
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(testPassword());
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(page.getByRole("heading", { name: "去邮箱确认，再回到这一页" })).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/join");
  const tab = await context.newPage(); // 邮件客户端在新标签页打开链接
  await tab.goto((await mailFor(request, email)).link);
  await tab.waitForLoadState("networkidle");
  if (new URL(tab.url()).pathname === "/join") {
    await expect(tab.getByRole("heading", { name: "没有找到邀请链接" })).toBeVisible();
    // EA-03b 15-17：粘贴框标签“邀请链接”，按钮“继续”，先核对再到确认页
    await tab.getByLabel("邀请链接", { exact: true }).fill(linkFor(baseURL!, token));
    await tab.getByRole("button", { name: "继续" }).click();
    await expect(tab.getByRole("heading", { name: /^加入“.*”？$/ })).toBeVisible();
  } else {
    // 落到别的页面时，用户只能重新打开原邀请链接
    await tab.goto(linkFor(baseURL!, token));
    await expect(tab.getByRole("heading", { name: /^加入“.*”？$/ })).toBeVisible({
      timeout: 30_000,
    });
  }
  await tab.getByRole("button", { name: "加入", exact: true }).click();
  await expect(tab.getByRole("heading", { name: /^已加入/ })).toBeVisible();
  await context.close();
});

test("已有空的个人团队的用户打开链接后切换到新团队", async ({ page, request, baseURL }) => {
  const admin = await createUser(request, "owner3");
  await me(request, admin);
  const teamName = `E2E 目标 ${randomUUID().slice(0, 4)}`;
  await api(request, admin, "PATCH", "/team", { name: teamName, request_id: randomUUID() });
  const user = await createUser(request, "solo");
  const before = await me(request, user); // 自动建好的个人团队
  const token = await newInvite(request, admin);
  await signInToRecord(page, user);
  await page.goto(linkFor(baseURL!, token));
  // EA-03b：确认页三句版（有空的个人团队，会被删除），点“加入”才加入
  await expect(page.getByRole("heading", { name: `加入“${teamName}”？` })).toBeVisible();
  await expect(
    page.getByText(
      "你现在的个人团队会被删除，连同里面的展会和公司背景与术语。团队里没有客户资料和记录。",
      { exact: true },
    ),
  ).toBeVisible();
  expect((await me(request, user)).team.id).toBe(before.team.id); // 确认前没有变化
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  await expect(page.getByText("你现在能看到团队的全部展会和客户。")).toBeVisible();
  const after = await me(request, user);
  expect(after.team.id).not.toBe(before.team.id);
  expect(after.role).toBe("member");
});

test("被拒绝：个人团队里已有客户 → 还不能加入，原团队不变", async ({ page, request, baseURL }) => {
  const admin = await createUser(request, "owner4");
  await me(request, admin);
  const teamName = `E2E 目标 <b>${randomUUID().slice(0, 4)}</b> & "引号"`;
  await api(request, admin, "PATCH", "/team", { name: teamName, request_id: randomUUID() });
  const user = await createUser(request, "has-data");
  const mine = await addCustomer(request, user);
  const token = await newInvite(request, admin);
  await signInToRecord(page, user);
  await page.goto(linkFor(baseURL!, token));
  const title = page.getByRole("heading", { name: `还不能加入“${teamName}”` });
  await expect(title).toBeVisible();
  expect(await title.evaluate((el) => el.querySelector("b"))).toBeNull(); // 团队名按文本显示，不当 HTML
  await expect(
    page.getByText("你现在的团队里还有客户资料或记录。一个账号只能在一个团队里。"),
  ).toBeVisible();
  await expect(page.getByText(/再删除这些客户和记录。/)).toBeVisible();
  await expect(page.getByText("只导出不会让你通过。")).toBeVisible();
  // EA-03b：拒绝在确认页之前显示，没有“加入”按钮
  await expect(page.getByRole("button", { name: "加入", exact: true })).toHaveCount(0);
  expect((await me(request, user)).team.id).toBe(mine.team.id);
});

test("被拒绝：失效的链接（作废 / 生成新链接后旧链接 / 乱写）显示同一个出错页", async ({
  page,
  request,
  baseURL,
}) => {
  const admin = await createUser(request, "owner5");
  await me(request, admin);
  const user = await createUser(request, "late");
  await signInToRecord(page, user);
  const revoked = await newInvite(request, admin);
  await api(request, admin, "DELETE", "/team/invite");
  const replaced = await newInvite(request, admin);
  await newInvite(request, admin); // replaced 随之失效
  const texts: string[] = [];
  for (const token of [revoked, replaced, "A".repeat(43), "short"]) {
    // 先离开 /join，让下一次打开是完整加载；/exhibitions 会在页面里跳到 /me/exhibitions，等跳完再走
    // （WebKit 会把没跳完时的 goto 报成“被另一次导航打断”）。
    await page.goto("/exhibitions");
    await page.waitForURL(/\/me\/exhibitions/);
    await page.goto(linkFor(baseURL!, token));
    await expect(page.getByRole("heading", { name: "这个邀请链接用不了" })).toBeVisible();
    texts.push(await page.locator("main").innerText());
  }
  expect(new Set(texts).size).toBe(1);
  await page.getByLabel("拿到新链接后粘贴到这里").fill("随便写的内容");
  // EA-03b：14-04 粘贴按钮写“继续”（与 15-17 一致）
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page.getByRole("heading", { name: "这个邀请链接用不了" })).toBeVisible();
});

test("管理员升为管理员、降为成员；移除前提示客户数，移除后对方 403", async ({ page, request }) => {
  const { admin, member } = await teamWithMember(request, "E2E 成员管理");
  const mm = await me(request, member);
  const ex = await api(
    request,
    admin,
    "POST",
    "/exhibitions",
    { name: "展" },
    (await me(request, admin)).membership_epoch,
  );
  const exId = (await ex.json()).id;
  for (let i = 0; i < 2; i++)
    await api(
      request,
      member,
      "POST",
      `/exhibitions/${exId}/leads`,
      { client_lead_id: randomUUID() },
      mm.membership_epoch,
    );
  await signInToRecord(page, admin);
  await page.goto("/team");
  const row = memberRow(page, member);
  await row.click();
  await page.getByRole("button", { name: "升为管理员" }).click();
  await expect(page.locator("main > [role=status]")).toContainText("已升为管理员。");
  await row.click();
  await page.getByRole("button", { name: "降为成员" }).click();
  await expect(page.locator("main > [role=status]")).toContainText("已降为成员。");
  await row.click();
  await page.getByRole("button", { name: "移除出团队" }).click();
  const confirm = page.getByRole("dialog", { name: /^移除 / });
  await expect(confirm).toContainText("2 位客户会留在团队里");
  await expect(confirm).toContainText("手机上可能还有没同步的内容");
  await confirm.getByRole("button", { name: "仍然移除" }).click();
  await expect(page.locator("main > [role=status]")).toContainText("已移除");
  await expect(row).toHaveCount(0);
  expect((await api(request, member, "GET", "/exhibitions")).status()).toBe(403);
});

/** PO 专门要求：移除进行中时面板不能被关闭，也不能重复提交。 */
for (const outcome of ["success", "failure"] as const) {
  test(`移除进行中面板不能关闭（${outcome}）`, async ({ page, request }) => {
    const { admin, member } = await teamWithMember(request, `E2E 忙状态 ${outcome}`);
    await signInToRecord(page, admin);
    await page.goto("/team");
    let deletes = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/v1/team/members/*", async (route) => {
      if (route.request().method() !== "DELETE") return route.continue();
      deletes += 1;
      await gate;
      if (outcome === "failure")
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "x" } }),
        });
      else await route.continue();
    });
    await memberRow(page, member).click();
    await page.getByRole("button", { name: "移除出团队" }).click();
    const sheet = page.getByRole("dialog", { name: /^移除 / });
    await sheet.getByRole("button", { name: "仍然移除" }).click();
    await expect(sheet.getByRole("button", { name: "正在移除" })).toBeVisible();
    const checks: Record<string, boolean> = {};
    await page.keyboard.press("Escape");
    checks.escape = await sheet.isVisible();
    await page.mouse.click(5, 5); // 遮罩区域
    checks.backdrop = await sheet.isVisible();
    checks.closeDisabled = await sheet.getByRole("button", { name: "关闭" }).isDisabled();
    checks.cancelDisabled = await sheet.getByRole("button", { name: "先不移除" }).isDisabled();
    await sheet
      .getByRole("button", { name: "正在移除" })
      .click({ force: true, clickCount: 3 })
      .catch(() => {});
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    checks.afterTabEnter = await sheet.isVisible();
    await page.mouse.wheel(0, 400).catch(() => {}); // 移动端模拟（WebKit 触屏）不支持滚轮
    checks.afterWheel = await sheet.isVisible();
    expect(checks).toEqual({
      escape: true,
      backdrop: true,
      closeDisabled: true,
      cancelDisabled: true,
      afterTabEnter: true,
      afterWheel: true,
    });
    release();
    if (outcome === "success") {
      await expect(sheet).toBeHidden();
      await expect(page.locator("main > [role=status]")).toContainText("已移除");
    } else {
      await expect(sheet.getByRole("alert")).toBeVisible();
      await expect(sheet.getByText("没移除成功，请再试一次。", { exact: true })).toBeVisible();
      await expect(sheet.getByRole("button", { name: "再移除一次" })).toBeEnabled();
      await sheet.getByRole("button", { name: "关闭" }).click();
      await expect(sheet).toBeHidden();
    }
    expect(deletes).toBe(1);
  });
}

test("浏览器后退：移除进行中按后退，只发一次删除", async ({ page, request }) => {
  const { admin, member } = await teamWithMember(request, "E2E 后退");
  await signInToRecord(page, admin);
  await page.goto("/team");
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  let deletes = 0;
  await page.route("**/api/v1/team/members/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    deletes += 1;
    await gate;
    await route.continue();
  });
  await memberRow(page, member).click();
  await page.getByRole("button", { name: "移除出团队" }).click();
  await page
    .getByRole("dialog", { name: /^移除 / })
    .getByRole("button", { name: "仍然移除" })
    .click();
  await page.goBack().catch(() => {});
  release();
  await page.waitForTimeout(1500);
  expect(deletes).toBe(1);
});

test("界面可量化项：360/390 无横向溢出、正文字号 ≥13px、成员面板的关闭按钮在屏幕内", async ({
  page,
  request,
}) => {
  const { admin, member } = await teamWithMember(request, "E2E 超长团队名称".repeat(6));
  await api(request, member, "PATCH", "/profile", {
    name: "nordwind.trade.fair.sales.team.member.very.long.name.without.spaces",
  });
  await signInToRecord(page, admin);
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/team");
    await expect(page.getByRole("heading", { name: "团队成员" })).toBeVisible();
    const report = await page.evaluate(() => {
      const fonts = [...document.querySelectorAll("main *")]
        .filter(
          (el) =>
            el.childNodes.length &&
            [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent?.trim()),
        )
        .map((el) => parseFloat(getComputedStyle(el).fontSize));
      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        minFont: Math.min(...fonts),
      };
    });
    expect(report.overflow).toBeLessThanOrEqual(0);
    expect(report.minFont).toBeGreaterThanOrEqual(13);
    await page.getByRole("button", { name: /nordwind\.trade/ }).click();
    const sheetReport = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]")!;
      const close = [...d.querySelectorAll("button")]
        .find((b) => b.textContent?.trim() === "关闭")!
        .getBoundingClientRect();
      return {
        closeInView: close.right <= window.innerWidth && close.left >= 0,
        overflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(sheetReport.closeInView).toBeTruthy();
    await page.keyboard.press("Escape");
  }
});

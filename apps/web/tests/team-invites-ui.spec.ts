import { expect, test, type Page, type Route } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { installFocusSampler, minRatio, tabWalk } from "./support/focus-sampler";
import {
  api,
  createUser,
  linkFor,
  memberRow,
  requireLocalStack,
  signInToRecord,
  switchUser,
  teamWithMember,
} from "./support/invite-stack";

/*
 * EA-03 界面可量化项（QA EA-QA-09A 编写，EA-QA-12 按 EA-03b 的确认步骤更新）：
 * 忙状态面板、焦点环、出错块播报、长名字折行、失败后按钮文字。前提同 team-invites.spec.ts。
 * 失败和挂起都用 page.route 在浏览器里构造，不改产品代码。
 */
requireLocalStack();

/** 拦截一个请求并挂起，直到 release()。 */
async function hold(page: Page, pattern: string, method: string) {
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let count = 0;
  await page.route(pattern, async (route: Route) => {
    if (route.request().method() !== method) return route.continue();
    count += 1;
    await gate;
    await route.continue();
  });
  return { release: () => release(), count: () => count };
}

const serverError = {
  status: 500,
  contentType: "application/json",
  body: '{"error":{"code":"INTERNAL_ERROR","message":"x"}}',
};

// EA-03b：已有有效链接时“生成新链接”先进 14-12 确认（主按钮“生成新链接”），“作废现有链接”先进 14-11（主按钮“作废链接”）
const cases = [
  {
    name: "升为管理员",
    method: "PATCH",
    url: "**/api/v1/team/members/*",
    confirm: null as null | { title: string; action: string },
  },
  {
    name: "生成新链接",
    method: "POST",
    url: "**/api/v1/team/invite",
    confirm: { title: "生成新的邀请链接？", action: "生成新链接" },
  },
  {
    name: "作废现有链接",
    method: "DELETE",
    url: "**/api/v1/team/invite",
    confirm: { title: "作废现在的邀请链接？", action: "作废链接" },
  },
];
for (const c of cases) {
  test(`忙状态保护：${c.name}`, async ({ page, request }) => {
    const { admin, member } = await teamWithMember(request, `E2E 忙 ${c.name}`);
    await api(request, admin, "POST", "/team/invite"); // 已有有效链接：按钮为“生成新链接”/“作废现有链接”
    await signInToRecord(page, admin);
    await page.goto("/team");
    const h = await hold(page, c.url, c.method);
    let dialog: RegExp | string;
    if (c.name === "升为管理员") {
      await memberRow(page, member).click();
      dialog = new RegExp(member.email.split("@")[0]);
    } else {
      await page.getByRole("button", { name: "邀请同事加入" }).click();
      dialog = "邀请同事加入";
    }
    await page.getByRole("dialog", { name: dialog }).getByRole("button", { name: c.name }).click();
    if (c.confirm) {
      // EA-03b：先出现确认内容，此时还没有发请求
      dialog = c.confirm.title;
      await expect(page.getByRole("dialog", { name: dialog })).toBeVisible();
      await page.waitForTimeout(300);
      expect(h.count()).toBe(0);
      await page
        .getByRole("dialog", { name: dialog })
        .getByRole("button", { name: c.confirm.action, exact: true })
        .click();
    }
    await expect.poll(() => h.count()).toBe(1);
    const sheet = page.getByRole("dialog", { name: dialog });
    await page.keyboard.press("Escape");
    const escape = await sheet.isVisible();
    await page.mouse.click(5, 5); // 遮罩区域
    const backdrop = await sheet.isVisible();
    await sheet
      .getByRole("button", { name: /^正在/ })
      .click({ force: true, clickCount: 2 })
      .catch(() => {});
    h.release();
    expect({ escape, backdrop }).toEqual({ escape: true, backdrop: true });
    expect(h.count()).toBe(1);
  });
}

test("焦点环：键盘聚焦时可见，颜色与背景对比 ≥ 3:1", async ({ page, request }) => {
  // 时间序列取样（聚焦同一帧起，每 25ms 到 400ms），不只读最终样式。
  await installFocusSampler(page);
  const { admin } = await teamWithMember(request, "E2E 焦点");
  await signInToRecord(page, admin);
  await page.goto("/team");
  await expect(page.getByRole("heading", { name: "团队成员" })).toBeVisible();
  const recs = await tabWalk(page, 16);
  const inPage = recs.filter((r) => r.tag === "BUTTON" || r.tag === "A");
  expect(inPage.length).toBeGreaterThan(2);
  // 页头品牌链接的绿色焦点环是已有问题（EA-QA-12 第 10 节，不属于邀请流程），不在这里断言。
  for (const r of inPage.filter((r) => !/展会线索/.test(r.text))) {
    expect(minRatio(r), `${r.text} ${JSON.stringify(r.samples[0])}`).not.toBeNull();
    expect(minRatio(r)!, r.text).toBeGreaterThanOrEqual(3);
  }
});

test("出错块可被读屏播报：成员列表读取失败、/join 加入失败", async ({ page, request, baseURL }) => {
  const { admin, token } = await teamWithMember(request, "E2E 出错");
  await signInToRecord(page, admin);
  await page.route("**/api/v1/team/members", (r) => r.fulfill(serverError));
  await page.goto("/team");
  await expect(page.getByRole("alert").filter({ hasText: "读取不到团队成员" })).toBeVisible();
  await page.unroute("**/api/v1/team/members");
  await switchUser(page, await createUser(request, "joiner"));
  await page.route("**/api/v1/invites/accept", (r) => r.fulfill(serverError));
  // 记录 alert 插入页面时的内容（读屏只播报新插入或内容变化的 alert）。
  await page.addInitScript(() => {
    const w = window as Window & { __alerts?: { how: string; text: string }[] };
    w.__alerts = [];
    const log = (el: Element, how: string) =>
      w.__alerts!.push({ how, text: (el.textContent ?? "").trim() });
    new MutationObserver((ms) => {
      for (const m of ms)
        for (const n of m.addedNodes)
          if (n instanceof Element) {
            if (n.matches('[role="alert"]')) log(n, "inserted");
            n.querySelectorAll('[role="alert"]').forEach((a) => log(a, "inserted-in-subtree"));
          }
    }).observe(document, { childList: true, subtree: true });
  });
  await page.goto(linkFor(baseURL!, token));
  // EA-03b：先到确认页；接受返回 500 → 结果不明确 → 自动核对（仍可加入）→ 确认页红色横幅 15-06
  await expect(page.getByRole("heading", { name: /^加入“.*”？$/ })).toBeVisible();
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByText("没加入成功，请再试一次。")).toBeVisible();
  const alerts = page.locator("main").getByRole("alert"); // 开发服务器的路由播报器在 main 外
  await expect(alerts).toHaveCount(1);
  await expect(alerts.first()).toHaveText("没加入成功，请再试一次。");
  // 插入时已经带着出错内容，而且之前页面上没有空的 alert 容器
  const history = await page.evaluate(
    () => (window as Window & { __alerts?: { how: string; text: string }[] }).__alerts,
  );
  expect(history?.map((h) => h.text)).toEqual(["没加入成功，请再试一次。"]);
  // 按钮不在 alert 里
  expect(await alerts.first().getByRole("button").count()).toBe(0);
});

test("长团队名在 /join 确认页和结果页 360 宽下折行不溢出", async ({ page, request, baseURL }) => {
  const long = "Nordwind-International-Trade-Fair-Sales-Team-" + "超长团队名称".repeat(8);
  const admin = await createUser(request, "longteam");
  await api(request, admin, "GET", "/me");
  await api(request, admin, "PATCH", "/team", {
    name: long.slice(0, 120),
    request_id: randomUUID(),
  });
  const token = (await (await api(request, admin, "POST", "/team/invite")).json()).token;
  const user = await createUser(request, "longjoin");
  await page.setViewportSize({ width: 360, height: 640 });
  await signInToRecord(page, user);
  await page.goto(linkFor(baseURL!, token));
  await expect(page.getByRole("heading", { name: /^加入“.*”？$/ })).toBeVisible();
  const overflow = () =>
    page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: /^已加入/ })).toBeVisible();
  expect(await overflow()).toBeLessThanOrEqual(0);
});

/** 失败后只改失败的那个动作的按钮文字（Designer 第二次查看）。请求被拦截并返回 500。 */
const failCases = [
  {
    action: "生成新链接",
    confirm: "生成新的邀请链接？", // 14-12
    confirmButton: "生成新链接",
    url: "**/api/v1/team/invite",
    method: "POST",
    restored: "生成新链接",
    other: "先不生成", // 失败横幅在确认内容里，另一个按钮是“先不生成”
    text: "没生成成功",
  },
  {
    action: "作废现有链接",
    confirm: "作废现在的邀请链接？", // 14-11
    confirmButton: "作废链接",
    url: "**/api/v1/team/invite",
    method: "DELETE",
    restored: "生成邀请链接",
    other: "先不作废",
    text: "没作废成功",
  },
];
for (const f of failCases) {
  test(`失败后只改失败动作的按钮：${f.action}`, async ({ page, request }) => {
    const { admin } = await teamWithMember(request, `E2E 失败 ${f.action}`);
    await api(request, admin, "POST", "/team/invite");
    await signInToRecord(page, admin);
    await page.goto("/team");
    await page.route(f.url, (route) =>
      route.request().method() === f.method ? route.fulfill(serverError) : route.continue(),
    );
    await page.getByRole("button", { name: "邀请同事加入" }).click();
    const sheet = page.getByRole("dialog", { name: "邀请同事加入" });
    await expect(sheet.getByRole("button", { name: "生成新链接" })).toBeVisible();
    await sheet.getByRole("button", { name: f.action }).click();
    const confirmSheet = page.getByRole("dialog", { name: f.confirm });
    await confirmSheet.getByRole("button", { name: f.confirmButton, exact: true }).click();
    await expect(confirmSheet.getByRole("alert")).toHaveText(`${f.text}，请再试一次。`);
    await expect(confirmSheet.getByRole("button", { name: "再试一次" })).toBeEnabled();
    await expect(confirmSheet.getByRole("button", { name: f.other })).toBeVisible();
    const labels = await confirmSheet.getByRole("button").allInnerTexts();
    expect(labels.filter((l) => l === "再试一次").length).toBe(1);
    // 重试成功后按钮文字恢复（生成成功切到“邀请链接已生成”；作废成功关闭面板，重新打开再看）
    await page.unroute(f.url);
    await confirmSheet.getByRole("button", { name: "再试一次" }).click();
    const anySheet = page.getByRole("dialog");
    if (f.action === "生成新链接") {
      await expect(anySheet.getByRole("button", { name: "复制链接" })).toBeVisible();
      await anySheet.getByRole("button", { name: "关闭" }).click();
    } else {
      await expect(anySheet).toBeHidden();
    }
    await page.getByRole("button", { name: "邀请同事加入" }).click();
    await expect(anySheet.getByRole("button", { name: "再试一次" })).toHaveCount(0);
    await expect(anySheet.getByRole("alert")).toHaveCount(0);
    await expect(anySheet.getByRole("button", { name: f.restored })).toBeVisible();
  });
}

test("失败后只改失败动作的按钮：升为管理员（成员面板）、移除", async ({ page, request }) => {
  const { admin, member } = await teamWithMember(request, "E2E 失败 角色");
  await signInToRecord(page, admin);
  await page.goto("/team");
  await page.route("**/api/v1/team/members/*", (route) =>
    ["PATCH", "DELETE"].includes(route.request().method())
      ? route.fulfill(serverError)
      : route.continue(),
  );
  const name = new RegExp(member.email.split("@")[0]);
  await memberRow(page, member).click();
  const memberSheet = page.getByRole("dialog", { name });
  await memberSheet.getByRole("button", { name: "升为管理员" }).click();
  // 失败的那个按钮写“再试一次”，其他按钮不变
  await expect(memberSheet.getByRole("alert")).toHaveText("没改成功，请再试一次。");
  await expect(memberSheet.getByRole("button", { name: "再试一次" })).toBeEnabled();
  await expect(memberSheet.getByRole("button", { name: "移除出团队" })).toBeVisible();
  await memberSheet.getByRole("button", { name: "移除出团队" }).click();
  const confirm = page.getByRole("dialog", { name: /^移除 / });
  await confirm.getByRole("button", { name: "仍然移除" }).click();
  await expect(confirm.getByRole("alert")).toHaveText("没移除成功，请再试一次。");
  await expect(confirm.getByRole("button", { name: "再移除一次" })).toBeEnabled();
  await expect(confirm.getByRole("button", { name: "先不移除" })).toBeEnabled();
  // 关掉面板后重试；成功后列表显示“管理员”，再打开面板时按钮恢复
  await page.unroute("**/api/v1/team/members/*");
  await confirm.getByRole("button", { name: "先不移除" }).click();
  if (await page.getByRole("dialog").count()) await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await memberRow(page, member).click();
  const again = page.getByRole("dialog", { name });
  await expect(again).toBeVisible();
  await again.getByRole("button", { name: /^(升为管理员|再试一次)$/ }).click();
  await expect(
    page.getByRole("button", { name: new RegExp(`${member.email.split("@")[0]}.*管理员`) }),
  ).toBeVisible();
  if (await again.count()) await page.keyboard.press("Escape");
  await memberRow(page, member).click();
  await expect(again.getByRole("button", { name: "降为成员" })).toBeVisible();
  await expect(again.getByRole("button", { name: "再试一次" })).toHaveCount(0);
});

test("移除确认正文里的长名字在 360 宽下折行不溢出", async ({ page, request }) => {
  const { admin, member } = await teamWithMember(request, "E2E 长名字");
  await api(request, member, "PATCH", "/profile", {
    name: "averyveryverylongunbrokenmailbox.name.nordwind-trade-example-sales",
  });
  await page.setViewportSize({ width: 360, height: 640 });
  await signInToRecord(page, admin);
  await page.goto("/team");
  await page.getByRole("button", { name: /averyveryvery/ }).click();
  await page.getByRole("button", { name: "移除出团队" }).click();
  const confirm = page.getByRole("dialog", { name: /^移除 / });
  await expect(confirm).toBeVisible();
  const m = await confirm.evaluate((d) => ({
    over: [...d.querySelectorAll("*")]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5)
      .map((el) => el.tagName + ":" + (el.textContent ?? "").slice(0, 20)),
    docOverflow: document.documentElement.scrollWidth - window.innerWidth,
  }));
  expect(m.over).toEqual([]);
  expect(m.docOverflow).toBeLessThanOrEqual(0);
});

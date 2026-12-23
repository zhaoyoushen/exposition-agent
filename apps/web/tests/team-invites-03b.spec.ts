import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  api,
  confirmElsewhere,
  confirmHeading,
  count,
  createUser,
  failWith,
  firstHeading,
  focused,
  linkFor,
  lost,
  mailFor,
  me,
  memberRow,
  namedTeam,
  navigationHistory,
  newInvite,
  pendingToken,
  reasons,
  recheckText,
  registerFromInvite,
  requireLocalStack,
  signIn,
  signInToRecord,
  switchUser,
  teamWithMember,
  testEmail,
  testPassword,
  trackApi,
  type User,
} from "./support/invite-stack";

/*
 * EA-03b 接受邀请前的确认步骤（QA EA-QA-12 编写的 03b-1 到 03b-26，03b-26 在 360、390 两种宽度各跑一次）。
 * 用 playwright.invites.config.ts 运行，前提见 support/invite-stack.ts。
 * “结果不明确”（断网、504/502/503、超过前端 8 秒的超时）都用 page.route 在浏览器里构造：
 * route.fetch() 让请求真的到达服务器，再用 fulfill 替换回应，模拟“服务器处理了、回应丢了”。
 * 编号和条目（第 N 条、15-xx、14-xx）对应 docs/ux/states.md 和架构师的 EA-03b 验收条目。
 */
requireLocalStack();

test("03b-1 确认页：打开只调预览；不加入不调接受、数据不变、提示条 15-09、链接仍可用", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "c1");
  const user = await createUser(request, "c1u");
  const mine = await me(request, user); // 已有个人团队 → 三句版
  await signInToRecord(page, user);
  const calls = trackApi(page);
  await page.goto(linkFor(baseURL!, token));
  await expect(confirmHeading(page, teamName)).toBeVisible();
  await expect(
    page.getByText("加入后，团队成员能看到你之后记录的全部客户。", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/你现在的个人团队会被删除/)).toBeVisible();
  await expect(page.getByText(`当前账号：${user.email}`)).toBeVisible();
  expect(count(calls, "POST /invites/preview")).toBe(1);
  expect(count(calls, "POST /invites/accept")).toBe(0);
  await page.getByRole("button", { name: "不加入", exact: true }).click();
  await page.waitForURL(/\/record/);
  await expect(page.getByText(`没有加入“${teamName}”。链接在有效期内还可以再打开。`)).toBeVisible();
  expect(count(calls, "POST /invites/accept")).toBe(0);
  expect(await pendingToken(page)).toBeNull();
  const after = await me(request, user);
  expect(after.team.id).toBe(mine.team.id);
  expect(after.membership_epoch).toBe(mine.membership_epoch);
  const other = await createUser(request, "c1o");
  expect((await api(request, other, "POST", "/invites/preview", { token })).status()).toBe(200); // 链接没有被作废
});

test("03b-2 新用户经登录进入 /join：整个核对和接受过程不发 GET /me，两句版，接受后恰好一行成员", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "c2");
  const user = await createUser(request, "c2u"); // 没读过 /me，没有任何团队
  const calls = trackApi(page);
  await page.goto(linkFor(baseURL!, token));
  await expect(page.getByRole("heading", { name: "先登录，再加入团队" })).toBeVisible();
  await page.getByRole("link", { name: "登录", exact: true }).click();
  await page.getByLabel("邮箱", { exact: true }).fill(user.email);
  await page.getByLabel("密码", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/个人团队会被删除/)).toHaveCount(0);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  expect(calls.filter((c) => c === "GET /me")).toEqual([]);
  expect(count(calls, "POST /invites/accept")).toBe(1);
});

test("03b-3 返回条“‹ 回到首页”：不发邀请请求、无提示条、清令牌；加入中不可用", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "c3");
  await signInToRecord(page, await createUser(request, "c3u"));
  await page.goto(linkFor(baseURL!, token));
  await expect(confirmHeading(page, teamName)).toBeVisible();
  const back = page.getByRole("button", { name: "回到首页" });
  await expect(back).toBeVisible();
  const calls = trackApi(page);
  await back.click();
  await page.waitForURL(/\/record/);
  await page.waitForLoadState("networkidle");
  expect(calls.filter((c) => c.includes("/invites/"))).toEqual([]);
  await expect(page.getByText(/没有加入“/)).toHaveCount(0);
  expect(await pendingToken(page)).toBeNull();
  // 加入中：返回条、“不加入”、“换一个账号”都不可用
  await page.goto(linkFor(baseURL!, token));
  await expect(confirmHeading(page, teamName)).toBeVisible();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  await page.route("**/api/v1/invites/accept", async (route) => {
    await gate;
    await route.continue();
  });
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("button", { name: "正在加入" })).toBeVisible();
  await expect(page.getByRole("button", { name: "回到首页" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "不加入" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "换一个账号" })).toBeDisabled();
  release();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
});

test("03b-4 已经是成员、两种拒绝页：先于确认页显示，没有“加入”，有当前账号行", async ({
  page,
  request,
  baseURL,
}) => {
  const { admin, teamName, token } = await namedTeam(request, "c4");
  await signInToRecord(page, admin);
  await page.goto(linkFor(baseURL!, token));
  await expect(page.getByRole("heading", { name: `你已经在“${teamName}”里了` })).toBeVisible();
  await expect(page.getByText(`当前账号：${admin.email}`)).toBeVisible();
  await expect(page.getByRole("button", { name: "加入", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "去记录" })).toBeVisible();
  // 所在团队还有其他成员
  const { admin: boss } = await teamWithMember(request, "E2E 03b 其他成员");
  await switchUser(page, boss);
  await page.goto(linkFor(baseURL!, token));
  await expect(page.getByRole("heading", { name: `还不能加入“${teamName}”` })).toBeVisible();
  await expect(
    page.getByText("你所在的团队还有其他成员，需要原团队管理员先把你移除。", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(`当前账号：${boss.email}`)).toBeVisible();
  await expect(page.getByRole("button", { name: "加入", exact: true })).toHaveCount(0);
});

test("03b-5 换一个账号：只退出本浏览器，令牌保留，换账号后回到这个邀请", async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "c5");
  const first = await createUser(request, "c5a");
  const second = await createUser(request, "c5b");
  // 另一台“设备”：同一账号在另一个浏览器上下文登录
  const other = await browser.newContext();
  const otherPage = await other.newPage();
  await signInToRecord(otherPage, first);
  await signInToRecord(page, first);
  await page.goto(linkFor(baseURL!, token));
  await expect(confirmHeading(page, teamName)).toBeVisible();
  await page.getByRole("button", { name: "换一个账号" }).click();
  const sheet = page.getByRole("dialog", { name: "换一个账号加入？" });
  await expect(sheet).toContainText(
    `会先退出 ${first.email}，回到邀请页。邀请链接会保留，用别的账号登录后可以继续加入。`,
  );
  await sheet.getByRole("button", { name: "退出并换账号" }).click();
  await expect(page.getByRole("heading", { name: "先登录，再加入团队" })).toBeVisible();
  expect(await pendingToken(page)).toBe(token);
  // 另一台设备上仍是登录状态
  await otherPage.reload();
  await otherPage.waitForLoadState("networkidle");
  expect(new URL(otherPage.url()).pathname).not.toBe("/login");
  await expect(otherPage.getByRole("heading", { name: /登录/ })).toHaveCount(0);
  await other.close();
  await page.getByRole("link", { name: "登录", exact: true }).click();
  await page.getByLabel("邮箱", { exact: true }).fill(second.email);
  await page.getByLabel("密码", { exact: true }).fill(second.password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(`当前账号：${second.email}`)).toBeVisible();
});

/** 已登录的新账号打开链接，停在确认页。 */
async function onConfirmPage(
  page: Page,
  request: APIRequestContext,
  label: string,
  baseURL: string,
) {
  const team = await namedTeam(request, label);
  const user = await createUser(request, `${label}u`);
  await signInToRecord(page, user);
  await page.goto(linkFor(baseURL, team.token));
  await expect(confirmHeading(page, team.teamName)).toBeVisible();
  return { ...team, user };
}

test("03b-6 结果不明确 A：接受已成功但回应丢失（504）→ 自动核对 → 显示加入成功，只发一次接受", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName } = await onConfirmPage(page, request, "c6", baseURL!);
  const calls = trackApi(page);
  await page.route("**/api/v1/invites/accept", async (route) => {
    await route.fetch(); // 服务器真的处理了
    await route.fulfill(lost(504)); // 回应丢了
  });
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  await expect(page.getByText(/没有加入|没加入成功/)).toHaveCount(0);
  expect(count(calls, "POST /invites/accept")).toBe(1);
  expect(count(calls, "POST /invites/preview")).toBe(1);
});

test("03b-7 结果不明确 B：接受没到服务器（断网）→ 自动核对可以加入 → 横幅“没加入成功”，不自动重交", async ({
  page,
  request,
  baseURL,
}) => {
  await onConfirmPage(page, request, "c7", baseURL!);
  const calls = trackApi(page);
  await page.route("**/api/v1/invites/accept", (route) => route.abort("internetdisconnected"));
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByText("没加入成功，请再试一次。", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "加入", exact: true })).toBeEnabled();
  await page.waitForTimeout(1000);
  expect(count(calls, "POST /invites/accept")).toBe(1);
  expect(count(calls, "POST /invites/preview")).toBe(1);
});

test("03b-8 结果不明确 C：接受回应丢失且自动核对也失败 → 15-07；“不加入”“重新确认”都先核对；从不自动接受", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName } = await onConfirmPage(page, request, "c8", baseURL!);
  const calls = trackApi(page);
  await page.route("**/api/v1/invites/accept", async (route) => {
    await route.fetch();
    await route.fulfill(lost(502));
  });
  // 断网：核对邀请和读取当前团队都失败（EA-20 F1 之后，预览说不了话时还要读团队 id 来判断）。
  await page.route("**/api/v1/invites/preview", (route) => route.abort("internetdisconnected"));
  await page.route("**/api/v1/team", (route) => route.abort("internetdisconnected"));
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByText("没能确认是否加入成功")).toBeVisible();
  await expect(page.getByText(recheckText.network)).toBeVisible();
  await expect(page.getByRole("button", { name: "重新确认" })).toBeVisible();
  await expect(page.getByText(/没有加入“/)).toHaveCount(0);
  const p1 = count(calls, "POST /invites/preview");
  // 核对仍失败时点“不加入”：先核对（仍失败）→ 留在本页
  await page.getByRole("button", { name: "不加入", exact: true }).click();
  await expect.poll(() => count(calls, "POST /invites/preview")).toBe(p1 + 1);
  await expect(page.getByText("没能确认是否加入成功")).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/join");
  // “重新确认”：也是先核对（仍失败）
  await page.getByRole("button", { name: "重新确认" }).click();
  await expect.poll(() => count(calls, "POST /invites/preview")).toBe(p1 + 2);
  await expect(page.getByText("没能确认是否加入成功")).toBeVisible();
  // 网络恢复后点“不加入”：核对发现已经是成员 → 显示加入成功，不说“没有加入”
  await page.unroute("**/api/v1/invites/preview");
  await page.getByRole("button", { name: "不加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  await expect(page.getByText(/没有加入“/)).toHaveCount(0);
  expect(count(calls, "POST /invites/accept")).toBe(1);
});

test("03b-9 结果不明确 D：接受没到服务器且核对失败 → 网络恢复后“重新确认”回到确认页，“不加入”才离开", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, user } = await onConfirmPage(page, request, "c9", baseURL!);
  const mine = await me(request, user);
  const calls = trackApi(page);
  await page.route("**/api/v1/invites/accept", (route) => route.abort("timedout"));
  await page.route("**/api/v1/invites/preview", (route) => route.abort("internetdisconnected"));
  await page.route("**/api/v1/team", (route) => route.abort("internetdisconnected"));
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByText("没能确认是否加入成功")).toBeVisible();
  await page.unroute("**/api/v1/invites/preview");
  await page.getByRole("button", { name: "重新确认" }).click();
  await expect(page.getByText("没加入成功，请再试一次。", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "加入", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "不加入", exact: true }).click();
  await page.waitForURL(/\/record/);
  await expect(page.getByText(`没有加入“${teamName}”。链接在有效期内还可以再打开。`)).toBeVisible();
  expect(count(calls, "POST /invites/accept")).toBe(1);
  expect((await me(request, user)).team.id).toBe(mine.team.id);
});

test("03b-10 加入中刷新（服务器没收到）：刷新后先核对，回到确认页；服务器已处理的情况见 03b-16", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName } = await onConfirmPage(page, request, "c10", baseURL!);
  // 请求停在浏览器里，不到服务器。不能 unroute：那会让挂起的请求立即失败，制造出测试自己的假象。
  await page.route("**/api/v1/invites/accept", () => new Promise(() => {}));
  page.on("dialog", (d) => void d.accept());
  // 点“加入”后先读当前团队（加入前的团队 id，EA-20 F1），再发接受：等接受真的发出去再开始计数。
  const sent = page.waitForRequest("**/api/v1/invites/accept");
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("button", { name: "正在加入" })).toBeVisible();
  await sent;
  const calls = trackApi(page);
  await page.reload();
  await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 30_000 });
  expect(count(calls, "POST /invites/preview")).toBe(1);
  expect(count(calls, "POST /invites/accept")).toBe(0);
});

test("03b-11 连点两次“加入”和两个标签页同时加入：只加入一次", async ({
  page,
  browser,
  request,
  baseURL,
}) => {
  const { teamName } = await onConfirmPage(page, request, "c11", baseURL!);
  const calls = trackApi(page);
  await page.getByRole("button", { name: "加入", exact: true }).dblclick();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  expect(count(calls, "POST /invites/accept")).toBe(1);
  // 两个标签页（同一上下文）
  const t2 = await namedTeam(request, "c11b");
  const u2 = await createUser(request, "c11v");
  const ctx = await browser.newContext();
  const p1 = await ctx.newPage();
  await signInToRecord(p1, u2);
  const p2 = await ctx.newPage();
  await p1.goto(linkFor(baseURL!, t2.token));
  await p2.goto(linkFor(baseURL!, t2.token));
  await expect(confirmHeading(p1, t2.teamName)).toBeVisible();
  await expect(confirmHeading(p2, t2.teamName)).toBeVisible();
  await Promise.all([
    p1.getByRole("button", { name: "加入", exact: true }).click(),
    p2.getByRole("button", { name: "加入", exact: true }).click(),
  ]);
  await expect(p1.getByRole("heading", { name: `已加入“${t2.teamName}”` })).toBeVisible();
  await expect(p2.getByRole("heading", { name: `已加入“${t2.teamName}”` })).toBeVisible();
  expect((await me(request, u2)).team.name).toBe(t2.teamName);
  await ctx.close();
});

test("03b-12 /team：三种操作先确认（焦点在关闭，“先不…”回到原按钮）；给别人升级不确认", async ({
  page,
  request,
}) => {
  const { admin, member } = await teamWithMember(request, "E2E 03b 确认");
  await signInToRecord(page, admin);
  await page.goto("/team");
  const calls = trackApi(page); // teamWithMember 已生成过一个有效链接
  await page.getByRole("button", { name: "邀请同事加入" }).click();
  const inv = page.getByRole("dialog", { name: "邀请同事加入" });
  // 作废 → 14-11
  await inv.getByRole("button", { name: "作废现有链接" }).click();
  const rv = page.getByRole("dialog", { name: "作废现在的邀请链接？" });
  await expect(rv).toContainText(
    "作废后，这个链接立刻不能用。正在用它加入的同事会失败，需要你重新发一个。",
  );
  expect(await focused(page)).toBe("BUTTON:关闭");
  expect(count(calls, "DELETE /team/invite")).toBe(0);
  await rv.getByRole("button", { name: "先不作废" }).click();
  expect(await focused(page)).toBe("BUTTON:作废现有链接");
  // 生成新链接 → 14-12
  await inv.getByRole("button", { name: "生成新链接" }).click();
  const nl = page.getByRole("dialog", { name: "生成新的邀请链接？" });
  await expect(nl).toContainText(
    /现在的链接有效到 .*。生成新链接后它立刻失效，已经发出去、还没用过的要重新发。/,
  );
  expect(await focused(page)).toBe("BUTTON:关闭");
  await nl.getByRole("button", { name: "先不生成" }).click();
  expect(await focused(page)).toBe("BUTTON:生成新链接");
  expect(count(calls, "POST /team/invite")).toBe(0);
  await inv.getByRole("button", { name: "作废现有链接" }).click();
  await rv.getByRole("button", { name: "作废链接", exact: true }).click();
  await expect.poll(() => count(calls, "DELETE /team/invite")).toBe(1);
  // 给别人升级：不确认，点一下就发请求
  await page.keyboard.press("Escape");
  await memberRow(page, member).click();
  const before = count(calls, `PATCH /team/members/${member.id}`);
  await page
    .getByRole("dialog", { name: new RegExp(member.email.split("@")[0]) })
    .getByRole("button", { name: "升为管理员" })
    .click();
  await expect.poll(() => count(calls, `PATCH /team/members/${member.id}`)).toBe(before + 1);
  await expect(page.getByText("已升为管理员。")).toBeVisible();
  // 把自己降为成员 → 14-13（读屏名称在“（我）”前可能有一个空格）
  await page
    .getByRole("button", { name: new RegExp(`${admin.email.split("@")[0]}\\s?（我）`) })
    .click();
  const selfSheet = page.getByRole("dialog", { name: new RegExp(admin.email.split("@")[0]) });
  await selfSheet.getByRole("button", { name: "降为成员" }).click();
  const ds = page.getByRole("dialog", { name: "把自己降为成员？" });
  await expect(ds).toContainText(
    "降级后，你不能再邀请同事、移除成员或修改角色，也不能自己改回来，需要别的管理员帮你升回去。",
  );
  expect(await focused(page)).toBe("BUTTON:关闭");
  expect(count(calls, `PATCH /team/members/${admin.id}`)).toBe(0);
  await ds.getByRole("button", { name: "先不降级" }).click();
  expect(await focused(page)).toBe("BUTTON:降为成员");
  await selfSheet.getByRole("button", { name: "降为成员" }).click();
  await ds.getByRole("button", { name: "降为成员", exact: true }).click();
  await expect(page.getByText("已降为成员。")).toBeVisible();
  // 降级后不再看到邀请按钮，看到成员说明
  await expect(page.getByRole("button", { name: "邀请同事加入" })).toHaveCount(0);
  await expect(
    page.getByText("只有管理员能邀请或移除成员。需要时，请联系管理员。", { exact: true }),
  ).toBeVisible();
});

test("03b-13 /team 移除结果不明确：先刷新成员列表，已不在就按成功显示", async ({
  page,
  request,
}) => {
  const { admin, member } = await teamWithMember(request, "E2E 03b 移除");
  await signInToRecord(page, admin);
  await page.goto("/team");
  const calls = trackApi(page);
  await page.route("**/api/v1/team/members/*", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    await route.fetch();
    await route.fulfill(lost(504));
  });
  await memberRow(page, member).click();
  await page.getByRole("button", { name: "移除出团队" }).click();
  await page.getByRole("button", { name: "仍然移除" }).click();
  await expect(page.getByText(/^已移除 /)).toBeVisible();
  await expect(page.getByText("没移除成功，请再试一次。")).toHaveCount(0);
  expect(count(calls, "GET /team/members")).toBeGreaterThanOrEqual(2);
  expect(count(calls, `DELETE /team/members/${member.id}`)).toBe(1);
});

test("03b-14 /team 底部“邀请同事加入”：只有管理员有；9 位成员时不挡住最后一项（含键盘聚焦）", async ({
  page,
  request,
}) => {
  const admin = await createUser(request, "c14");
  await me(request, admin);
  const token = await newInvite(request, admin);
  const members: User[] = [];
  for (let i = 0; i < 8; i++) {
    const m = await createUser(request, `c14m${i}`);
    await api(request, m, "POST", "/invites/accept", { token });
    members.push(m);
  }
  await signInToRecord(page, admin);
  await page.goto("/team");
  const last = page.getByRole("button", { name: /c14m7/ });
  await expect(last).toBeVisible();
  await expect(page.getByRole("button", { name: "邀请同事加入" })).toBeVisible();
  await last.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  const geo = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement;
    const r = el.getBoundingClientRect();
    const b = [...document.querySelectorAll("button")]
      .find((x) => x.textContent?.trim() === "邀请同事加入")!
      .getBoundingClientRect();
    window.scrollTo(0, document.documentElement.scrollHeight);
    return { focusedBottom: r.bottom, barTop: b.top };
  });
  const atEnd = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('section[aria-label="成员列表"] li')];
    const r = rows[rows.length - 1].getBoundingClientRect();
    const b = [...document.querySelectorAll("button")]
      .find((x) => x.textContent?.trim() === "邀请同事加入")!
      .getBoundingClientRect();
    return { lastBottom: r.bottom, barTop: b.top };
  });
  expect(geo.focusedBottom).toBeLessThanOrEqual(geo.barTop + 0.5);
  expect(atEnd.lastBottom).toBeLessThanOrEqual(atEnd.barTop + 0.5);
  // 普通成员：没有按钮、有说明
  await switchUser(page, members[0]);
  await page.goto("/team");
  await expect(
    page.getByText("只有管理员能邀请或移除成员。需要时，请联系管理员。", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "邀请同事加入" })).toHaveCount(0);
});

test("03b-15 /join 加载：只出现“正在打开…”/“正在核对邀请链接…”，不出现“正在加入团队…”", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "c15");
  const user = await createUser(request, "c15u");
  // 记下页面出现过的每一版文字（每次 DOM 变化取一次）
  await page.addInitScript(() => {
    const w = window as Window & { __texts?: string[] };
    w.__texts = [];
    const grab = () => {
      const t = (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
      if (t && !w.__texts!.includes(t)) w.__texts!.push(t);
    };
    new MutationObserver(grab).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  const texts = () =>
    page.evaluate(() => (window as Window & { __texts?: string[] }).__texts ?? []);
  await page.goto(linkFor(baseURL!, token)); // 未登录
  await expect(page.getByRole("heading", { name: "先登录，再加入团队" })).toBeVisible();
  const signedOut = await texts();
  await signIn(page, user, "/join");
  await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 30_000 });
  for (const t of [...signedOut, ...(await texts())]) expect(t).not.toContain("正在加入团队");
});

test("03b-16 加入请求已被服务器处理、回应还没到时刷新页面 → 刷新后显示“你已经在…里了”", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, user } = await onConfirmPage(page, request, "c16", baseURL!);
  let accepted = false;
  await page.route("**/api/v1/invites/accept", async (route) => {
    const res = await route.fetch(); // 服务器已处理
    accepted = true;
    await new Promise((r) => setTimeout(r, 4000)); // 回应慢
    await route.fulfill({ response: res }).catch(() => {}); // 页面已刷新，回应无处可交
  });
  page.on("dialog", (d) => void d.accept());
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect.poll(() => accepted).toBe(true);
  await page.reload();
  await expect(firstHeading(page)).toHaveText(`你已经在“${teamName}”里了`, { timeout: 15_000 });
  expect((await me(request, user)).team.name).toBe(teamName);
});

test("03b-17 /join 15-07 三种原因的原文：没有回应、超时、服务器 5xx", async ({
  page,
  request,
  baseURL,
}) => {
  test.setTimeout(180_000);
  for (const reason of reasons) {
    const { teamName, token } = await namedTeam(request, `c17${reason.slice(0, 3)}`);
    await switchUser(page, await createUser(request, `c17${reason.slice(0, 3)}u`));
    // 确认页出现时会读一次当前团队（加入之前的团队 id，EA-20 F1）。等它读完再断网：
    // 这个用例模拟的是“页面已经好好打开，点加入时网络断了”。
    const teamRead = page.waitForResponse(
      (r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/v1/team",
    );
    await page.goto(linkFor(baseURL!, token));
    await expect(confirmHeading(page, teamName)).toBeVisible();
    await teamRead;
    await page.route("**/api/v1/invites/accept", async (route) => {
      await route.fetch();
      await route.fulfill(lost(502));
    });
    await page.route("**/api/v1/invites/preview", (route) => failWith(route, reason));
    // 预览说不了话时还要读当前团队（EA-20 F1）：同样的原因读不到，才是“没能确认”。
    await page.route("**/api/v1/team", (route) => failWith(route, reason));
    await page.getByRole("button", { name: "加入", exact: true }).click();
    const banner = page.getByRole("alert").filter({ hasText: "没能确认是否加入成功" });
    await expect(banner).toBeVisible({ timeout: 20_000 });
    await expect(banner).toContainText(recheckText[reason]);
    await expect(page.getByRole("button", { name: "重新确认" })).toBeVisible();
    await expect(page.getByRole("button", { name: "不加入", exact: true })).toBeVisible();
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }
});

/*
 * EA-20（PR #50）F1 之后的等待时间：断网时“没能确认是否加入成功”在大约一个请求超时（8 秒）内出现，
 * 不是几个超时先后相加；点“加入”时确认页的团队读取还挂着，接受也不等它。
 */
test("03b-17b 断网（请求挂起到超时）：接受不等挂着的团队读取，“没能确认”约 8 秒内出现", async ({
  page,
  request,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const { teamName, token } = await namedTeam(request, "c17b");
  await switchUser(page, await createUser(request, "c17bu"));
  // 从一开始团队读取就挂着（确认页的那次也是）：点“加入”时它还没回来。
  await page.route("**/api/v1/team", (route) => failWith(route, "timeout"));
  await page.goto(linkFor(baseURL!, token));
  await expect(confirmHeading(page, teamName)).toBeVisible();
  let acceptSentAt = 0;
  await page.route("**/api/v1/invites/accept", async (route) => {
    acceptSentAt = Date.now();
    await route.fetch();
    await route.fulfill(lost(502));
  });
  await page.route("**/api/v1/invites/preview", (route) => failWith(route, "timeout"));
  const clickedAt = Date.now();
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect.poll(() => acceptSentAt, { timeout: 3_000 }).toBeGreaterThan(0);
  expect(acceptSentAt - clickedAt).toBeLessThan(3_000); // 接受没有等团队读取
  const banner = page.getByRole("alert").filter({ hasText: "没能确认是否加入成功" });
  await expect(banner).toBeVisible({ timeout: 12_000 }); // 一个 8 秒超时加余量
  expect(Date.now() - acceptSentAt).toBeLessThan(12_000);
  await expect(banner).toContainText(recheckText.timeout);
  await expect(page.getByText(/没有加入“|没加入成功/)).toHaveCount(0);
});

test("03b-18 /team 刷新也失败：生成、作废、改角色、移除 × 三种原因的原文", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  const ops = [
    {
      op: "生成",
      title: "没能确认是否生成成功",
      mut: ["POST", "**/api/v1/team/invite"],
      refresh: "**/api/v1/team/invite",
    },
    {
      op: "作废",
      title: "没能确认是否作废成功",
      mut: ["DELETE", "**/api/v1/team/invite"],
      refresh: "**/api/v1/team/invite",
    },
    {
      op: "改角色",
      title: "没能确认角色是否改成功",
      mut: ["PATCH", "**/api/v1/team/members/*"],
      refresh: "**/api/v1/team/members",
    },
    {
      op: "移除",
      title: "没能确认是否移除成功",
      mut: ["DELETE", "**/api/v1/team/members/*"],
      refresh: "**/api/v1/team/members",
    },
  ] as const;
  for (const o of ops) {
    for (const reason of reasons) {
      const { admin, member } = await teamWithMember(request, `E2E 03b 刷新 ${o.op} ${reason}`);
      await switchUser(page, admin);
      await page.goto("/team");
      await expect(memberRow(page, member)).toBeVisible();
      await page.route(o.mut[1], async (route) => {
        if (route.request().method() !== o.mut[0]) return route.fallback();
        await route.fetch();
        await route.fulfill(lost(504));
      });
      await page.route(o.refresh, (route) =>
        route.request().method() === "GET" ? failWith(route, reason) : route.fallback(),
      );
      if (o.op === "生成" || o.op === "作废") {
        await page.getByRole("button", { name: "邀请同事加入" }).click();
        await page
          .getByRole("button", { name: o.op === "生成" ? "生成新链接" : "作废现有链接" })
          .click();
        await page
          .getByRole("button", { name: o.op === "生成" ? "生成新链接" : "作废链接", exact: true })
          .last()
          .click();
      } else {
        await memberRow(page, member).click();
        if (o.op === "改角色") await page.getByRole("button", { name: "升为管理员" }).click();
        else {
          await page.getByRole("button", { name: "移除出团队" }).click();
          await page.getByRole("button", { name: "仍然移除" }).click();
        }
      }
      const alert = page.getByRole("dialog").getByRole("alert");
      await expect(alert).toContainText(o.title, { timeout: 20_000 });
      await expect(alert).toContainText(recheckText[reason]);
      const buttons = await page.getByRole("dialog").getByRole("button").allInnerTexts();
      expect(buttons, `${o.op}/${reason}`).toContain("重新确认");
      expect(
        buttons.filter((b) => /再试一次|再移除一次/.test(b)),
        `${o.op}/${reason}`,
      ).toEqual([]);
      await page.unrouteAll({ behavior: "ignoreErrors" });
    }
  }
});

test("03b-19 粘贴框：不是邀请链接时字段级出错、不跳转；长邮箱的当前账号行最多两行、不横向溢出", async ({
  page,
  request,
  baseURL,
}) => {
  await signInToRecord(page, await createUser(request, "c19u"));
  await page.goto("/join");
  await expect(page.getByRole("heading", { name: "没有找到邀请链接" })).toBeVisible();
  await page.getByLabel("邀请链接", { exact: true }).fill("随便写的内容");
  await page.getByRole("button", { name: "继续" }).click();
  await expect(page.getByText("这不是邀请链接，请粘贴完整的链接。")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("没有找到邀请链接");
  expect(new URL(page.url()).pathname).toBe("/join");
  // 长邮箱
  const longUser = await createUser(
    request,
    "c19-averyveryverylongmailboxname-for-account-line-wrapping-check",
  );
  const { teamName, token } = await namedTeam(request, "c19t");
  await page.setViewportSize({ width: 360, height: 640 });
  await switchUser(page, longUser);
  await page.goto(linkFor(baseURL!, token));
  await expect(confirmHeading(page, teamName)).toBeVisible();
  const account = await page.evaluate(() => {
    const p = [...document.querySelectorAll("p")].find((x) =>
      x.textContent?.startsWith("当前账号："),
    )!;
    return {
      // R2：很长的邮箱最多两行（line-clamp），不撑出横向滚动。
      lines: Math.round(
        p.getBoundingClientRect().height / parseFloat(getComputedStyle(p).lineHeight),
      ),
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
    };
  });
  expect(account.lines).toBeGreaterThanOrEqual(1);
  expect(account.lines).toBeLessThanOrEqual(2);
  expect(account.overflowX).toBeLessThanOrEqual(0);
});

test("03b-20 真实 Supabase + Mailpit：注册 → 未确认先点 → 确认邮件在新标签页打开 → 原页面继续加入；令牌不外泄", async ({
  browser,
  request,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const { teamName, token } = await namedTeam(request, "c20");
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const urls: string[] = [];
  const bodies: string[] = [];
  const watch = (p: Page) =>
    p.on("request", (r) => {
      urls.push(`${r.method()} ${r.url()} ref=${r.headers()["referer"] ?? ""}`);
      if (r.postData()?.includes(token)) bodies.push(`${r.method()} ${new URL(r.url()).pathname}`);
    });
  watch(page);
  await page.goto(linkFor(baseURL!, token));
  await expect(page.getByRole("heading", { name: "先登录，再加入团队" })).toBeVisible();
  const email = testEmail("mail");
  const password = testPassword();
  await registerFromInvite(page, email, password);
  const storageAwaiting = await page.evaluate(
    () =>
      JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + document.cookie,
  );
  expect(storageAwaiting).not.toContain(password);
  // 还没确认邮箱就点
  await page.getByRole("button", { name: "我已确认，登录" }).click();
  await expect(
    page.getByText("还没有确认。请先在邮箱里点确认链接，再回来点一次。", { exact: true }),
  ).toBeVisible();
  // 邮件里没有邀请令牌
  const mail = await mailFor(request, email);
  expect(mail.html + mail.text + mail.raw).not.toContain(token);
  expect(mail.link).not.toContain(token);
  // 新标签页打开确认链接：那里没有令牌，显示 15-17
  const tab = await ctx.newPage();
  watch(tab);
  await tab.goto(mail.link);
  await expect(firstHeading(tab)).toHaveText("没有找到邀请链接", { timeout: 30_000 });
  // 原页面：跨标签页同步后自动进入核对，或点按钮
  await page.waitForTimeout(3000);
  if (!(await confirmHeading(page, teamName).isVisible()))
    await page.getByRole("button", { name: "我已确认，登录" }).click();
  await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(`当前账号：${email}`)).toBeVisible();
  await expect(page.getByText(/个人团队会被删除/)).toHaveCount(0);
  await page.getByRole("button", { name: "加入", exact: true }).click();
  await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
  expect(await pendingToken(page)).toBeNull();
  // 令牌只在预览和接受的请求体里；不在地址、Referer、localStorage、cookie、浏览历史（只有 Chromium 能读）里
  expect(urls.filter((u) => u.includes(token))).toEqual([]);
  expect([...new Set(bodies)].sort()).toEqual([
    "POST /api/v1/invites/accept",
    "POST /api/v1/invites/preview",
  ]);
  expect(await page.evaluate(() => JSON.stringify({ ...localStorage }))).not.toContain(token);
  expect(JSON.stringify(await ctx.cookies())).not.toContain(token);
  for (const p of [page, tab]) {
    const history = await navigationHistory(p);
    if (history) expect(history.filter((u) => u.includes(token))).toEqual([]);
  }
  await ctx.close();
});

test("03b-21 真实 Mailpit：原页面关掉后，同一标签页或新标签页重新打开邀请链接、在 15-17 粘贴链接都能继续；在另一台设备确认后再点能继续", async ({
  browser,
  request,
  baseURL,
}) => {
  test.setTimeout(240_000);
  // A：关掉原页面 → 新页面打开确认链接（15-17）→ 同一标签页、新标签页再打开邀请链接
  {
    const { teamName, token } = await namedTeam(request, "c21a");
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(linkFor(baseURL!, token));
    const email = testEmail("close");
    await registerFromInvite(page, email, testPassword());
    await page.close();
    const p2 = await ctx.newPage();
    await p2.goto((await mailFor(request, email)).link);
    await expect(p2.getByRole("heading", { name: "没有找到邀请链接" })).toBeVisible({
      timeout: 30_000,
    });
    // 同一个标签页（已在 /join）里再打开邀请链接，只是 # 片段变化（QA D1，已在 cb789ad 修复）
    await p2.goto(linkFor(baseURL!, token));
    await expect(confirmHeading(p2, teamName)).toBeVisible({ timeout: 15_000 });
    // 新标签页打开同一个邀请链接，也能加入
    const p3 = await ctx.newPage();
    await p3.goto(linkFor(baseURL!, token));
    await expect(confirmHeading(p3, teamName)).toBeVisible({ timeout: 30_000 });
    await p3.getByRole("button", { name: "加入", exact: true }).click();
    await expect(p3.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
    await ctx.close();
  }
  // B：关掉原页面 → 15-17 粘贴链接
  {
    const { teamName, token } = await namedTeam(request, "c21b");
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(linkFor(baseURL!, token));
    const email = testEmail("paste");
    await registerFromInvite(page, email, testPassword());
    await page.close();
    const p2 = await ctx.newPage();
    await p2.goto((await mailFor(request, email)).link);
    await expect(p2.getByRole("heading", { name: "没有找到邀请链接" })).toBeVisible({
      timeout: 30_000,
    });
    await p2.getByLabel("邀请链接", { exact: true }).fill(linkFor(baseURL!, token));
    await p2.getByRole("button", { name: "继续" }).click();
    await expect(confirmHeading(p2, teamName)).toBeVisible();
    await p2.getByRole("button", { name: "加入", exact: true }).click();
    await expect(p2.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
    await ctx.close();
  }
  // C：未确认先点 → 在另一台设备（另一个浏览器上下文）点确认链接 → 原页面再点
  {
    const { teamName, token } = await namedTeam(request, "c21c");
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(linkFor(baseURL!, token));
    const email = testEmail("dev2");
    await registerFromInvite(page, email, testPassword());
    await page.getByRole("button", { name: "我已确认，登录" }).click();
    await expect(
      page.getByText("还没有确认。请先在邮箱里点确认链接，再回来点一次。", { exact: true }),
    ).toBeVisible();
    await confirmElsewhere(page, (await mailFor(request, email)).link);
    await page.getByRole("button", { name: "我已确认，登录" }).click();
    await expect(confirmHeading(page, teamName)).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "加入", exact: true }).click();
    await expect(page.getByRole("heading", { name: `已加入“${teamName}”` })).toBeVisible();
    await ctx.close();
  }
});

test("03b-22 R1：/team 四种操作收到真实的 4xx 拒绝（自己已被别的管理员降级 → 403）：显示原因，按钮不改字", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  for (const op of ["生成", "作废", "改角色", "移除"] as const) {
    const { admin, member } = await teamWithMember(request, `E2E 03b R1 ${op}`);
    // 第二位管理员
    const b = await createUser(request, "r1b");
    await api(request, b, "POST", "/invites/accept", { token: await newInvite(request, admin) });
    await api(request, admin, "PATCH", `/team/members/${b.id}`, { role: "admin" });
    if (op === "生成") await api(request, admin, "DELETE", "/team/invite"); // 没有有效链接：直接生成，不确认
    await switchUser(page, admin);
    await page.goto("/team");
    await expect(memberRow(page, member)).toBeVisible();
    // 打开面板后，另一位管理员把我降为成员
    let label: string;
    if (op === "生成" || op === "作废") {
      await page.getByRole("button", { name: "邀请同事加入" }).click();
      if (op === "作废") await page.getByRole("button", { name: "作废现有链接" }).click();
      label = op === "生成" ? "生成邀请链接" : "作废链接";
    } else {
      await memberRow(page, member).click();
      if (op === "移除") await page.getByRole("button", { name: "移除出团队" }).click();
      label = op === "改角色" ? "升为管理员" : "仍然移除";
    }
    await api(request, b, "PATCH", `/team/members/${admin.id}`, { role: "member" });
    const resp = page.waitForResponse(
      (r) =>
        r.url().includes("/api/v1/team/") &&
        ["POST", "DELETE", "PATCH"].includes(r.request().method()),
    );
    await page.getByRole("button", { name: label, exact: true }).click();
    expect((await resp).status(), op).toBe(403);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("alert")).toBeVisible();
    const buttons = await dialog.getByRole("button").allInnerTexts();
    expect(buttons, op).toContain(label); // 按钮不改字
    expect(
      buttons.filter((x) => /再试一次|再移除一次|重新确认/.test(x)),
      op,
    ).toEqual([]);
  }
});

/** 粘贴框（main 里唯一的输入框）的出错状态：aria-invalid、aria-describedby 指向的说明、是否有焦点。 */
const pasteBoxState = (page: Page) =>
  page.evaluate(() => {
    const i = document.querySelector("main input") as HTMLInputElement;
    const ids = (i.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
    return {
      invalid: i.getAttribute("aria-invalid"),
      msg: ids.map((id) => document.getElementById(id)?.textContent?.trim() ?? "").join("|"),
      focused: document.activeElement === i,
    };
  });

/** 打开 15-17（没有找到邀请链接）或 14-04（这个邀请链接用不了）。 */
async function openPasteBox(page: Page, where: "15-17" | "14-04") {
  if (where === "15-17") await page.goto("/join");
  else {
    await page.goto("/record");
    await page.goto(`/join#t=${"Q".repeat(43)}`);
  }
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    where === "15-17" ? "没有找到邀请链接" : "这个邀请链接用不了",
  );
}

test("03b-23 R3：粘贴框空着/不是邀请链接：不发请求、不跳转、字段级出错、焦点回到框；顺带修的多余横幅不再出现", async ({
  page,
  request,
}) => {
  await signInToRecord(page, await createUser(request, "r3u"));
  for (const where of ["15-17", "14-04"] as const) {
    await openPasteBox(page, where);
    const calls = trackApi(page);
    const btn = page.getByRole("button", { name: "继续" });
    if (!(await btn.isDisabled())) await btn.click(); // 空着
    await page.getByRole("textbox").fill("随便写的内容");
    await btn.click();
    await expect.poll(() => pasteBoxState(page)).toMatchObject({ invalid: "true", focused: true });
    expect((await pasteBoxState(page)).msg).toContain("这不是邀请链接，请粘贴完整的链接。");
    expect(calls.filter((c) => c.includes("/invites/"))).toEqual([]);
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(
      where === "15-17" ? "没有找到邀请链接" : "这个邀请链接用不了",
    );
    // 出错只在字段上，没有另外的红色横幅
    await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  }
});

test("03b-24 顺带修的：成员面板出错时，整页只有一条红色横幅（隐藏的移除面板不再多渲染一条）", async ({
  page,
  request,
}) => {
  const { admin, member } = await teamWithMember(request, "E2E 03b 横幅");
  await signInToRecord(page, admin);
  await page.goto("/team");
  await page.route("**/api/v1/team/members/*", (r) =>
    r.request().method() === "PATCH"
      ? r.fulfill({
          status: 409,
          contentType: "application/json",
          body: '{"error":{"code":"TEAM_CHANGED","message":"团队刚刚有变化，请再试一次。"}}',
        })
      : r.fallback(),
  );
  await memberRow(page, member).click();
  await page.getByRole("button", { name: "升为管理员" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  const banners = await page.evaluate(() =>
    [...document.querySelectorAll('[role="alert"],[role="status"]')]
      .map((e) => (e.textContent ?? "").trim())
      .filter((t) => t.includes("团队刚刚有变化")),
  );
  expect(banners).toHaveLength(1);
});

test("03b-25 N1：粘贴框出错后按输入重新校验；失焦不变；第一次点继续前不报错；改对后点一次就只发一次预览", async ({
  page,
  request,
  baseURL,
}) => {
  const { teamName, token } = await namedTeam(request, "n1");
  await signInToRecord(page, await createUser(request, "n1u"));
  const notLink = "这不是邀请链接，请粘贴完整的链接。";
  for (const where of ["15-17", "14-04"] as const) {
    await openPasteBox(page, where);
    const box = page.getByRole("textbox");
    const go = page.getByRole("button", { name: "继续" });
    const calls = trackApi(page);
    // 第一次点“继续”之前：键盘输入错误内容、失焦，都不报错
    await box.click();
    await page.keyboard.type("abc");
    await page.keyboard.press("Tab");
    expect(await pasteBoxState(page)).toMatchObject({ invalid: null, msg: "" });
    // 真实点击“继续”（按坐标点，不经过 Playwright 的 locator.click）
    const bb = await go.boundingBox();
    await page.mouse.click(bb!.x + bb!.width / 2, bb!.y + bb!.height / 2);
    expect(await pasteBoxState(page)).toMatchObject({
      invalid: "true",
      msg: notLink,
      focused: true,
    });
    // 按输入重新校验：清空 → “请粘贴邀请链接。”；再输错 → 回到“不是邀请链接”；失焦不变
    await box.fill("");
    expect(await pasteBoxState(page)).toMatchObject({ invalid: "true", msg: "请粘贴邀请链接。" });
    await page.keyboard.type("xyz");
    expect(await pasteBoxState(page)).toMatchObject({ invalid: "true", msg: notLink });
    await page.keyboard.press("Tab");
    expect(await pasteBoxState(page)).toMatchObject({ invalid: "true", msg: notLink });
    // 粘贴有效链接（insertText 相当于一次输入）→ 立即去掉出错
    await box.focus();
    await box.fill("");
    await page.evaluate(
      (text) => {
        const i = document.querySelector("main input") as HTMLInputElement;
        i.focus();
        document.execCommand("insertText", false, text);
      },
      linkFor(baseURL!, token),
    );
    expect((await pasteBoxState(page)).invalid).not.toBe("true");
    // 粘贴后立即用回车提交——只发一次预览，不接受
    await page.keyboard.press("Enter");
    await expect(confirmHeading(page, teamName)).toBeVisible();
    expect(count(calls, "POST /invites/preview")).toBe(1);
    expect(count(calls, "POST /invites/accept")).toBe(0);
    // 回到无令牌状态做下一轮
    await page.getByRole("button", { name: "回到首页" }).click();
    await page.waitForURL(/\/record/);
  }
  // 鼠标：出错后改对，立即用真实鼠标点一次“继续”就提交
  await page.goto("/join");
  const box = page.getByRole("textbox");
  const go = page.getByRole("button", { name: "继续" });
  await go.click();
  await box.click();
  await box.fill(linkFor(baseURL!, token));
  const calls = trackApi(page);
  const bb = await go.boundingBox();
  await page.mouse.click(bb!.x + bb!.width / 2, bb!.y + bb!.height / 2);
  await expect(confirmHeading(page, teamName)).toBeVisible();
  expect(calls.filter((c) => c === "POST /invites/preview")).toHaveLength(1);
});

for (const vp of [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
]) {
  test(`03b-26 成员行：很长的本人名字在 ${vp.width} 宽下只截断名字，“（我）”“管理员”完整，读屏名称完整`, async ({
    page,
    request,
  }) => {
    const longName = "Nordwind-International-Trade-Fair-Sales-Representative-超长名字测试";
    const admin = await createUser(request, "longme");
    await me(request, admin);
    await api(request, admin, "PATCH", "/profile", { name: longName });
    const m = await createUser(request, "longmem");
    await api(request, m, "POST", "/invites/accept", { token: await newInvite(request, admin) });
    await api(request, m, "PATCH", "/profile", { name: `${longName}-成员` });
    await page.setViewportSize(vp);
    await signInToRecord(page, admin);
    await page.goto("/team");
    const row = page.getByRole("button", { name: new RegExp(`^${longName}\\s?（我）`) });
    await expect(row).toBeVisible();
    const geo = await row.evaluate((b) => {
      const spans = [...b.querySelectorAll("span")];
      const name = spans.find((s) => s.classList.contains("truncate"))!;
      const me = spans.find((s) => s.textContent === "（我）")!;
      const role = spans.find((s) => s.textContent === "管理员")!;
      const rb = b.getBoundingClientRect();
      const inside = (e: Element) => {
        const r = e.getBoundingClientRect();
        return r.left >= rb.left - 0.5 && r.right <= rb.right + 0.5 && r.width > 0;
      };
      return {
        nameTruncated: name.scrollWidth > name.clientWidth,
        meVisible: inside(me) && me.scrollWidth <= me.clientWidth + 0.5,
        roleVisible: inside(role) && role.scrollWidth <= role.clientWidth + 0.5,
        hOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    const snap = await page.getByRole("region", { name: "成员列表" }).ariaSnapshot();
    expect(geo).toMatchObject({ nameTruncated: true, meVisible: true, roleVisible: true });
    expect(geo.hOverflow).toBeLessThanOrEqual(0);
    expect(snap).toMatch(new RegExp(`${longName}\\s?（我） 管理员`));
    expect(snap).toContain(`${longName}-成员`);
  });
}

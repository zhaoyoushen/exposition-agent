// EA-03b 截图：/dev/join 的每个 /join 状态和 /dev/team 新增的团队状态，360x640 和 390x844 各一张。
// 用法（仓库根目录）：
//   1. cd apps/web && npm run dev -- --port 3131    （开发服务器；预览页不连后端）
//   2. node docs/ux/tools/capture-ea03b-join.mjs     （可用 BASE_URL 覆盖地址）
// 输出：docs/ux/screenshots/ea-03b-review/<状态>-<宽>x<高>.png
// /join 的状态不隐藏页眉页脚：未登录状态的公开页页眉、已登录状态的返回条都是要验收的页面框。
// 依赖：apps/web 的 @playwright/test 和本机 Edge（与 apps/web/playwright.config.ts 相同）。
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(
  path.join(here, "../../../apps/web/package.json"),
);
const { chromium } = require("@playwright/test");

const base = process.env.BASE_URL ?? "http://127.0.0.1:3131";
const out = path.join(here, "../screenshots/ea-03b-review");
fs.mkdirSync(out, { recursive: true });
const join = [
  "join-opening",
  "join-signed-out",
  "join-awaiting-email",
  "join-awaiting-unconfirmed",
  "join-awaiting-rejected",
  "join-awaiting-busy",
  "join-checking",
  "join-check-failed",
  "join-check-failed-server",
  "join-confirm",
  "join-confirm-two",
  "join-confirm-long",
  "join-joining",
  "join-rechecking",
  "join-not-joined",
  "join-unclear",
  "join-already-member",
  "join-joined",
  "join-invalid",
  "join-no-token",
  "join-has-customer-data",
  "join-has-other-members",
  "join-switch-account",
  "join-long-email-confirm",
  "join-long-email-unclear",
  "join-long-email-already-member",
  "join-unclear-timeout",
];
const team = [
  "team-long-own-name",
  "team-list",
  "team-member-readonly",
  "team-invite-active",
  "team-confirm-revoke",
  "team-confirm-new-link",
  "team-self-detail",
  "team-confirm-demote-self",
  "team-member-detail",
  "team-remove-verifying",
  "team-remove-failed",
  "team-remove-unclear",
  "team-revoke-rejected",
  "team-remove-rejected",
  "team-role-unclear",
];
const browser = await chromium.launch({ channel: "msedge" });
const problems = [];
let shots = 0;
for (const viewport of [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
]) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  for (const [route, states] of [
    ["join", join],
    ["team", team],
  ]) {
    for (const state of states) {
      // ONLY=状态1,状态2：只重拍这几个状态（其他截图不动）。
      if (process.env.ONLY && !process.env.ONLY.split(",").includes(state))
        continue;
      await page.goto(`${base}/dev/${route}?state=${state}`, {
        waitUntil: "networkidle",
      });
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(300);
      // /dev/team 在 (public) 路由组里，藏起开发页的旧页眉页脚；/join 的页面框保留。
      await page.addStyleTag({
        content:
          route === "team"
            ? ".site-header,.site-footer,nextjs-portal{display:none!important}"
            : "nextjs-portal{display:none!important}",
      });
      const overflow = await page.evaluate(
        () =>
          document.documentElement.scrollWidth >
          document.documentElement.clientWidth,
      );
      if (overflow)
        problems.push(`${state} ${viewport.width}: horizontal overflow`);
      await page.screenshot({
        path: path.join(
          out,
          `${state}-${viewport.width}x${viewport.height}.png`,
        ),
      });
      shots += 1;
    }
  }
  // Designer R3：粘贴框取不到令牌时字段级出错（15-17 和 14-04 各拍空的和乱写的）。
  for (const [state, text] of process.env.ONLY
    ? []
    : [
        ["join-no-token", ""],
        ["join-no-token", "hello"],
        ["join-invalid", "hello"],
      ]) {
    await page.goto(`${base}/dev/join?state=${state}`, {
      waitUntil: "networkidle",
    });
    await page.evaluate(() => document.fonts.ready);
    await page.addStyleTag({
      content: "nextjs-portal{display:none!important}",
    });
    if (text) await page.getByRole("textbox").fill(text);
    await page.getByRole("button", { name: "继续" }).click();
    await page.waitForTimeout(200);
    const name = `${state}-paste-${text ? "garbage" : "empty"}`;
    await page.screenshot({
      path: path.join(out, `${name}-${viewport.width}x${viewport.height}.png`),
    });
    shots += 1;
  }
  await context.close();
}
await browser.close();
console.log(
  problems.length ? problems.join("\n") : `ok: ${shots} screenshots in ${out}`,
);

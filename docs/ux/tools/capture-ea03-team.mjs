// EA-03 团队界面截图：/dev/team 预览页的每个状态，360x640 和 390x844 各一张，供 Designer 视觉验收。
// 用法（仓库根目录）：
//   1. cd apps/web && npm run dev -- --port 3130    （开发服务器；预览页不连后端）
//   2. node docs/ux/tools/capture-ea03-team.mjs      （可用 BASE_URL 覆盖地址）
// 输出：docs/ux/screenshots/ea-03-review/<状态>-<宽>x<高>.png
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

const base = process.env.BASE_URL ?? "http://127.0.0.1:3130";
const out = path.join(here, "../screenshots/ea-03-review");
fs.mkdirSync(out, { recursive: true });
const states = [
  "team-list",
  "team-invite-first",
  "team-invite-created",
  "team-invite-active",
  "team-member-detail",
  "team-last-admin",
  "team-confirm-remove",
  "team-remove-busy",
  "team-remove-failed",
  "team-long-name",
  "team-role-failed",
  "team-invite-create-failed",
  "team-invite-revoke-failed",
  "team-remove-long-name",
  "team-member-readonly",
  "join-signed-out",
  "join-joining",
  "join-joined",
  "join-invalid",
  "join-no-token",
  "join-has-customer-data",
  "join-has-other-members",
  "join-failed",
];
const browser = await chromium.launch({ channel: "msedge" });
const problems = [];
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
  for (const state of states) {
    await page.goto(`${base}/dev/team?state=${state}`, {
      waitUntil: "networkidle",
    });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    // 预览页从页面主体开始截：把旧的站点页眉页脚和开发服务器角标藏起来，只看本故事的界面。
    await page.addStyleTag({
      content:
        ".site-header,.site-footer,nextjs-portal{display:none!important}",
    });
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    if (overflow)
      problems.push(`${state} ${viewport.width}: horizontal overflow`);
    await page.screenshot({
      path: path.join(out, `${state}-${viewport.width}x${viewport.height}.png`),
    });
  }
  // 键盘焦点环（QA EA-QA-09）：Tab 到主按钮和成员行，聚焦的瞬间就量焦点环颜色，必须是流程蓝
  // rgb(47, 111, 176)，不能是过渡中的白色；截图在聚焦后立即拍。
  for (const [name, role, label] of [
    ["team-focus-primary", "button", "邀请同事加入"],
    ["team-focus-row", "button", "王小雨"],
  ]) {
    await page.goto(`${base}/dev/team?state=team-list`, {
      waitUntil: "networkidle",
    });
    await page.evaluate(() => document.fonts.ready);
    await page.addStyleTag({
      content:
        ".site-header,.site-footer,nextjs-portal{display:none!important}",
    });
    const target = page.getByRole(role, { name: label });
    await target.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const color = await target.evaluate(
      (el) => getComputedStyle(el).outlineColor,
    );
    if (color !== "rgb(47, 111, 176)")
      problems.push(
        `${name} ${viewport.width}: focus ring ${color} at focus time`,
      );
    await page.screenshot({
      path: path.join(out, `${name}-${viewport.width}x${viewport.height}.png`),
    });
  }
  await context.close();
}
await browser.close();
console.log(
  problems.length
    ? problems.join("\n")
    : `ok: ${(states.length + 2) * 2} screenshots in ${out}`,
);

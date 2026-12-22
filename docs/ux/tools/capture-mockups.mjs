// 把 mockups/*.html 截图到 screenshots/mockup-*.png，供评审预览。用法：node docs/ux/tools/capture-mockups.mjs
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
// 可用环境变量 PW_DIR 指向装有 playwright 的临时目录；否则从 apps/web 解析 @playwright/test。
const require = createRequire(process.env.PW_DIR ? path.join(process.env.PW_DIR, "package.json") : path.join(here, "../../../apps/web/package.json"));
const { chromium } = process.env.PW_DIR ? require("playwright") : require("@playwright/test");
const dir = path.join(here, "../mockups");
const browser = await chromium.launch({ channel: "msedge" });
const page = await browser.newPage({ viewport: { width: 1360, height: 1000 } });
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".html"))) {
  await page.goto(pathToFileURL(path.join(dir, f)).href, { waitUntil: "load" });
  await page.waitForTimeout(600);
  await page.screenshot({ path: path.join(here, "../screenshots", `mockup-${f.replace(".html", ".png")}`), fullPage: true });
  console.log("shot", f);
}
await browser.close();

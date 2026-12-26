// 把样稿里的每一部手机单独铺满真实手机视口截图，并做自动检查（EA-UX-02）。
// 用法：
//   node docs/ux/tools/audit-mockups.mjs [文件名前缀...]
//   例：node docs/ux/tools/audit-mockups.mjs 01 08    只处理 01-*.html 和 08-*.html
// 依赖：playwright。默认从 apps/web 解析；也可以用环境变量 PW_DIR 指向装有 playwright 的临时目录
//   （EA-UX-02 用的是仓库外的临时目录，没有把依赖提交进仓库）。
// 输出：
//   screenshots/states/<样稿>-<序号>-<宽>x<高>.png  每部手机一张
//     <序号> 是手机在样稿里的次序；写了 data-shot="06b" 的（后来插进来的一屏）用它自己的编号，不占次序，后面的编号不变
//   tools/audit-report.json                          自动检查结果（对比度、触控尺寸、溢出）
// 检查口径：
//   - 对比度：文字颜色对“最近的不透明背景色”，按 WCAG 2.x 相对亮度公式计算；
//     小于 18.66px 粗体 / 24px 常规的文字门槛 4.5，大字 3.0。渐变背景、图片背景跳过并记录。
//   - 触控：button、a、[role=radio]、input、textarea、summary 的可见尺寸小于 44×44 记一条；
//     输入框被 label 整行包住时按 label 的尺寸算（整行可点）。
//     行内文字链接（a 在段落中）也会被记下，由人工判断。
//   - 溢出：元素 scrollWidth 超出 clientWidth 1px 以上且 overflow 不是 hidden/auto 的；
//     以及手机外框本身的横向溢出。
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const base = process.env.PW_DIR
  ? path.join(process.env.PW_DIR, "package.json")
  : path.join(here, "../../../apps/web/package.json");
const require = createRequire(base);
const { chromium } = require("playwright");

const dir = path.join(here, "../mockups");
const outDir = path.join(here, "../screenshots/states");
fs.mkdirSync(outDir, { recursive: true });
const filters = process.argv.slice(2);
const files = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith(".html") && f !== "index.html")
  .filter((f) => filters.length === 0 || filters.some((p) => f.startsWith(p)));
const viewports = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
];

// 让第 n 部手机铺满视口，隐藏其余内容。只在截图时注入，不改样稿本身。
const soloCss = (n) => `
  .board-title, .frame-caption { display: none !important; }
  body { background: var(--paper) !important; }
  .board { padding: 0 !important; gap: 0 !important; display: block !important; }
  .frame-wrap { display: none !important; }
  .frame-wrap:nth-of-type(${n}) { display: block !important; }
  .phone { width: 100vw !important; height: 100vh !important; border-radius: 0 !important; box-shadow: none !important; }
`;

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
const report = [];
for (const vp of viewports) {
  const context = await browser.newContext({ viewport: vp, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  // 不访问外网：拦掉 Google Fonts，按离线情况（系统字体回退）检查，最接近弱网现场。
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  for (const f of files) {
    await page.goto(pathToFileURL(path.join(dir, f)).href, { waitUntil: "load" });
    const count = await page.locator(".frame-wrap").count();
    let ordinal = 0;
    for (let i = 1; i <= count; i++) {
      await page.goto(pathToFileURL(path.join(dir, f)).href, { waitUntil: "load" });
      const own = await page.locator(".frame-wrap").nth(i - 1).getAttribute("data-shot");
      const shot = own ?? String(++ordinal).padStart(2, "0");
      await page.addStyleTag({ content: soloCss(i) });
      await page.evaluate(() => document.fonts.ready);
      const name = `${f.replace(".html", "")}-${shot}-${vp.width}x${vp.height}.png`;
      await page.screenshot({ path: path.join(outDir, name) });
      const issues = await page.evaluate(auditInPage, i);
      report.push({ file: f, frame: own ?? ordinal, viewport: `${vp.width}x${vp.height}`, shot: `screenshots/states/${name}`, ...issues });
      const n = issues.contrast.length + issues.touch.length + issues.overflow.length;
      console.log(`${name}  对比度不足 ${issues.contrast.length} · 触控偏小 ${issues.touch.length} · 溢出 ${issues.overflow.length}${n ? "" : "  ✓"}`);
    }
  }
  await context.close();
}
await browser.close();
fs.writeFileSync(path.join(here, "audit-report.json"), JSON.stringify(report, null, 2));

// ---- 在页面里运行的检查函数（会被序列化，不能引用外部变量） ----
function auditInPage(n) {
  const phone = document.querySelectorAll(".frame-wrap")[n - 1]?.querySelector(".phone");
  const out = { contrast: [], touch: [], overflow: [], skipped: 0 };
  if (!phone) return out;
  const parse = (c) => {
    const m = c.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const blend = (top, bottom) => ({
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  });
  // 自下而上合成背景：收集祖先链上的背景色，遇到不透明的就停。
  const bgOf = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage !== "none") return { gradient: true };
      const c = parse(cs.backgroundColor);
      if (c && c.a > 0) { layers.push(c); if (c.a >= 1) break; }
    }
    let acc = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = layers.length - 1; i >= 0; i--) acc = blend(layers[i], acc);
    return acc;
  };
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
  };
  const label = (el) => (el.innerText || el.value || el.getAttribute("aria-label") || el.placeholder || "").trim().replace(/\s+/g, " ").slice(0, 40);
  const seen = new Set();
  // 对比度：每个直接含文字的元素
  const walker = document.createTreeWalker(phone, NodeFilter.SHOW_TEXT);
  for (let t = walker.nextNode(); t; t = walker.nextNode()) {
    if (!t.textContent.trim()) continue;
    const el = t.parentElement;
    if (!el || seen.has(el) || !visible(el) || el.closest('[aria-hidden="true"]')) continue;
    seen.add(el);
    // 有意做成“被遮罩/降饱和”的背景层不计
    if (el.closest(".mini-home") || (el.closest(".scroll") && el.closest(".scroll").style.filter)) continue;
    const cs = getComputedStyle(el);
    const fg = parse(cs.color);
    const bg = bgOf(el);
    if (!fg || bg.gradient) { out.skipped++; continue; }
    let eff = fg;
    // 祖先 opacity 会冲淡文字
    let op = 1;
    for (let e = el; e && e !== phone.parentElement; e = e.parentElement) op *= Number(getComputedStyle(e).opacity);
    eff = blend({ ...fg, a: fg.a * op }, bg);
    const L1 = lum(eff), L2 = lum(bg);
    const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    const size = parseFloat(cs.fontSize);
    const bold = Number(cs.fontWeight) >= 700;
    const large = size >= 24 || (bold && size >= 18.66);
    const need = large ? 3 : 4.5;
    if (ratio < need) out.contrast.push({ text: t.textContent.trim().slice(0, 30), ratio: +ratio.toFixed(2), need, size, color: cs.color });
  }
  // 触控尺寸
  for (const el of phone.querySelectorAll("button, a, [role=radio], input, textarea, summary, select")) {
    if (!visible(el) || el.closest('[aria-hidden="true"]') || el.closest(".mini-home")) continue;
    if (el.closest(".scroll") && el.closest(".scroll").style.filter) continue;
    // 输入框被 label 整行包住时，可点区域是整行（P1-4），按 label 的尺寸判断
    const host = (el.matches("input, textarea, select") && el.closest("label")) || el;
    const r = host.getBoundingClientRect();
    if (r.width < 44 || r.height < 44) out.touch.push({ el: el.tagName.toLowerCase() + (el.className ? "." + String(el.className).split(" ").join(".") : ""), text: label(el), w: Math.round(r.width), h: Math.round(r.height) });
  }
  // 溢出：超出手机宽度，或内容被意外挤出
  const pr = phone.getBoundingClientRect();
  for (const el of phone.querySelectorAll("*")) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (r.right > pr.right + 1 || r.left < pr.left - 1) {
      if (!el.closest(".sheet-scrim") || el.closest(".sheet")) {
        if (!(el.parentElement && getComputedStyle(el.parentElement).overflowX !== "visible" && el.parentElement !== phone))
          out.overflow.push({ el: el.tagName.toLowerCase() + "." + String(el.className).split(" ")[0], text: label(el), right: Math.round(r.right - pr.right) });
      }
    }
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX === "visible" && cs.whiteSpace === "nowrap" && el.clientWidth > 0) {
      out.overflow.push({ el: el.tagName.toLowerCase() + "." + String(el.className).split(" ")[0], text: label(el), note: "nowrap 文字超出容器" });
    }
  }
  // 省略号截断（ellipsis）的文字也记下来，供人工判断是否丢了关键信息
  out.truncated = [];
  for (const el of phone.querySelectorAll("*")) {
    const cs = getComputedStyle(el);
    if (visible(el) && cs.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1) out.truncated.push(label(el));
    if (visible(el) && cs.webkitLineClamp !== "none" && el.scrollHeight > el.clientHeight + 2) out.truncated.push("[多行截断] " + label(el));
  }
  // 首屏内是否能看到底部操作（拇指区）
  return out;
}

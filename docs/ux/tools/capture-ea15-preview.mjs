// 渲染 EA-15 草稿 PR #8 的 /dev/ui 预览页并测量（EA-UX-02）。分支需先导出到仓库外临时目录并 `npm run dev -- --port 3322`。
// 用法：在装有 playwright 的目录运行 node capture-ea15-preview.mjs；输出目录见 out。
import { chromium } from "playwright";
import fs from "node:fs";
const out = "C:/Users/zhysh/AppData/Local/Temp/ea-ux-02-pw/ea15";
const url = "http://127.0.0.1:3322/dev/ui";
const b = await chromium.launch({ channel: "msedge" });
const report = {};
for (const vp of [{ width: 360, height: 640 }, { width: 390, height: 844 }]) {
  const tag = `${vp.width}x${vp.height}`;
  const ctx = await b.newContext({ viewport: vp, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const p = await ctx.newPage();
  await p.goto(url, { waitUntil: "networkidle" });
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: `${out}/ui-${tag}-viewport.png` });
  await p.screenshot({ path: `${out}/ui-${tag}-full.png`, fullPage: true });
  // 测量：按钮尺寸、字体实际使用、对比度
  report[tag] = await p.evaluate(() => {
    const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const v = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r: v[0], g: v[1], b: v[2], a: v.length > 3 ? v[3] : 1 }; };
    const lum = ({ r, g, b }) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
    const blend = (t, u) => ({ r: t.r * t.a + u.r * (1 - t.a), g: t.g * t.a + u.g * (1 - t.a), b: t.b * t.a + u.b * (1 - t.a), a: 1 });
    const bgOf = (el) => { const L = []; for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c.a > 0) { L.push(c); if (c.a >= 1) break; } } let acc = { r: 255, g: 255, b: 255, a: 1 }; for (let i = L.length - 1; i >= 0; i--) acc = blend(L[i], acc); return acc; };
    const ratio = (el) => { const cs = getComputedStyle(el); let op = 1; for (let e = el; e; e = e.parentElement) op *= Number(getComputedStyle(e).opacity); const bg = bgOf(el); const fg = blend({ ...parse(cs.color), a: parse(cs.color).a * op }, bg); const a = lum(fg), c = lum(bg); return +((Math.max(a, c) + .05) / (Math.min(a, c) + .05)).toFixed(2); };
    const btns = [...document.querySelectorAll("main button, main a[class*=min-h], section[aria-label='确认操作'] button")].map((e) => { const r = e.getBoundingClientRect(); return { text: e.innerText.trim(), w: Math.round(r.width), h: Math.round(r.height), ratio: ratio(e), disabled: e.disabled || false, font: getComputedStyle(e).fontFamily.slice(0, 40), size: getComputedStyle(e).fontSize }; });
    const chips = [...document.querySelectorAll("[data-tone]")].map((e) => { const r = e.getBoundingClientRect(); const t = e.querySelector("span:last-child") || e; return { tone: e.dataset.tone, text: e.innerText.trim().slice(0, 20), h: Math.round(r.height), w: Math.round(r.width), ratio: ratio(t), size: getComputedStyle(e).fontSize }; });
    const texts = [...document.querySelectorAll("main p, main h1, main h2")].map((e) => ({ text: e.innerText.trim().slice(0, 24), ratio: ratio(e), size: getComputedStyle(e).fontSize, weight: getComputedStyle(e).fontWeight }));
    const bar = document.querySelector("section[aria-label='确认操作']").getBoundingClientRect();
    return { btns, chips, texts, actionBar: { top: Math.round(bar.top), bottom: Math.round(bar.bottom), h: Math.round(bar.height), vh: innerHeight }, fonts: [...document.fonts].filter(f => f.status === "loaded").map(f => f.family + " " + f.weight) };
  });
  // 聚焦态：Tab 到第一个按钮
  await p.keyboard.press("Tab"); await p.keyboard.press("Tab");
  await p.screenshot({ path: `${out}/ui-${tag}-focus.png` });
  // 按下态：在“存下来”按钮上按住
  const btn = p.getByRole("button", { name: "存下来" });
  await btn.scrollIntoViewIfNeeded(); const bb = await btn.boundingBox();
  await p.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2); await p.mouse.down();
  await p.screenshot({ path: `${out}/ui-${tag}-pressed.png`, clip: { x: 0, y: Math.max(0, bb.y - 20), width: vp.width, height: 200 } });
  await p.mouse.up();
  // 打开 Sheet
  await p.getByRole("button", { name: "打开底部面板" }).click();
  await p.waitForTimeout(400);
  await p.screenshot({ path: `${out}/ui-${tag}-sheet.png` });
  await p.keyboard.press("Escape");
  // 短内容：把撑高块删掉，看 ActionBar 位置
  await p.evaluate(() => { document.querySelector("main > div[aria-hidden]").remove(); document.querySelectorAll("main > section").forEach((s, i) => { if (i > 0) s.remove(); }); window.scrollTo(0, 0); });
  await p.waitForTimeout(200);
  await p.screenshot({ path: `${out}/ui-${tag}-short-content.png` });
  report[tag].actionBarShort = await p.evaluate(() => { const r = document.querySelector("section[aria-label='确认操作']").getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: innerHeight }; });
  await ctx.close();
}
// 中英混排字重对比：同一句在 400/600/700 下
const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
const p = await ctx.newPage();
await p.goto(url, { waitUntil: "networkidle" });
await p.evaluate(() => {
  const m = document.querySelector("main");
  const box = document.createElement("div");
  box.className = "font-sans";
  box.style.cssText = "background:#fff;padding:12px;border-radius:14px;display:grid;gap:6px";
  const rows = [["400 16px", 400, 16], ["600 16px", 600, 16], ["700 16px", 700, 16], ["700 24px 客户名", 700, 24], ["600 13px 标签", 600, 13]];
  for (const [l, w, s] of rows) { const d = document.createElement("div"); d.style.cssText = `font-weight:${w};font-size:${s}px;line-height:1.5;border-bottom:1px dashed #d6ddd6`; d.textContent = `${l}｜Lena Vogt 硅胶收纳盒 EUR 1.80 / 个 MOQ 3000 pcs`; box.append(d); }
  const t = document.createElement("div"); t.className = "font-num"; t.style.cssText = "font-size:72px;font-weight:700;line-height:1"; t.textContent = "00:27 11:11"; box.append(t);
  const t2 = document.createElement("div"); t2.className = "font-sans"; t2.style.cssText = "font-size:72px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums"; t2.textContent = "00:27 11:11"; box.append(t2);
  m.prepend(box); window.scrollTo(0, 0);
});
await p.waitForTimeout(300);
await p.screenshot({ path: `${out}/ui-mixed-weights-390.png`, clip: { x: 0, y: 0, width: 390, height: 520 } });
report.timerWidth = await p.evaluate(() => [...document.querySelectorAll("main > div:first-child > div")].slice(-2).map(e => { const r = document.createRange(); r.selectNodeContents(e); return Math.round(r.getBoundingClientRect().width); }));
await b.close();
fs.writeFileSync(`${out}/report.json`, JSON.stringify(report, null, 1));
console.log(JSON.stringify(report, null, 1).slice(0, 6000));

// 把 mockup-src/ 下的片段和 shared.css 拼成自包含 HTML（内联 CSS，可离线打开）。
// 用法：node docs/ux/tools/build-mockups.mjs
// 片段占位符：{{TABBAR:<record|inbox|leads|me>:<待处理数>[:dot]}}（:dot = “记录”标签带红点，EA-08 删除前 24 小时）、{{CTX:<ok|local|fail|offline>:<文字>}}、{{STATUS}}
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, "mockup-src");
const out = path.join(here, "..", "mockups");
const css = fs.readFileSync(path.join(src, "shared.css"), "utf8");

const icons = {
  record: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M3 13l3-8h12l3 8v6H3z"/><path d="M3 13h5l1 2h6l1-2h5"/></svg>',
  leads: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><path d="M16 4.8a3.3 3.3 0 0 1 0 6.4M18 14.8c1.8.7 3 2.5 3.5 5.2"/></svg>',
  me: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="8" r="4"/><path d="M4 21c1-4.4 4.2-6.5 8-6.5s7 2.1 8 6.5"/></svg>',
};
const tabs = [
  ["record", "记录"],
  ["inbox", "待处理"],
  ["leads", "客户"],
  ["me", "我的"],
];

function tabbar(active, count, flag) {
  const items = tabs
    .map(([key, label]) => {
      const badge = key === "inbox" && Number(count) > 0 ? `<span class="badge">${count}</span>` : "";
      // 红点不带数字；当前就在“记录”页时不显示（横幅已经在页面上）。读屏靠隐藏文字说明。
      const dot = key === "record" && flag === "dot" && active !== "record" ? '<span class="tab-dot" aria-hidden="true"></span><span class="sr-only">，有内容 24 小时内删除</span>' : "";
      const current = key === active ? ' aria-current="page"' : "";
      return `<a class="tab" href="#"${current}>${icons[key]}${badge}${dot}<span>${label}</span></a>`;
    })
    .join("");
  return `<nav class="tabbar" aria-label="主导航">${items}</nav>`;
}

function ctx(kind, text) {
  return `<div class="context-bar">
  <button class="show-chip" type="button" aria-label="切换展会"><strong>法兰克福春季家居展</strong><span>第 2 天 · 中欧时间</span></button>
  <button class="sync-pill ${kind}" type="button"><span class="dot"></span>${text}</button>
</div>`;
}

const status = '<div class="statusbar" aria-hidden="true"><span>10:24</span><span>5G ▮▮▮</span></div>';

const pages = fs.readdirSync(src).filter((f) => f.endsWith(".html"));
for (const file of pages) {
  const raw = fs.readFileSync(path.join(src, file), "utf8");
  const [, title = file] = raw.match(/<!--\s*title:\s*(.+?)\s*-->/) ?? [];
  const body = raw
    .replace(/\{\{TABBAR:(\w+):(\d+)(?::(\w+))?\}\}/g, (_, a, c, f) => tabbar(a, c, f))
    .replace(/\{\{CTX:(\w+):([^}]+)\}\}/g, (_, k, t) => ctx(k, t))
    .replace(/\{\{STATUS\}\}/g, status);
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · 展位信号样稿</title>
<!-- 可选网络字体；离线时回退到系统中文字体，不影响阅读。 -->
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Barlow:wght@400;600;700&family=Barlow+Semi+Condensed:wght@700&display=swap" rel="stylesheet">
<style>
${css}
</style>
</head>
<body>
${body}
</body>
</html>
`;
  fs.writeFileSync(path.join(out, file), html);
  console.log("built", file);
}

// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/*
 * 设计令牌守护测试：
 * 1. 默认调色板和圆角被清空（--color-*: initial / --radius-*: initial），只剩方向 A 的令牌；
 * 2. 组件实际用到的“文字色 / 底色”组合满足 WCAG AA（正文 ≥ 4.5:1）。
 * 取值已由 Designer 确认（docs/ux/tokens.md §7）；以后任何改值都必须仍然满足这里的对比度要求。
 */
const css = readFileSync(new URL("./globals.css", import.meta.url), "utf8");
const theme = css.match(/@theme\s*\{([\s\S]*?)\n\}/)![1];

function token(name: string): string {
  const match = theme.match(new RegExp(`--color-${name}:\\s*(#[0-9a-fA-F]{6})`));
  if (!match) throw new Error(`缺少令牌 --color-${name}`);
  return match[1];
}

/** WCAG 2.x 相对亮度与对比度公式。 */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(fg: string, bg: string): number {
  const [a, b] = [luminance(fg), luminance(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}

describe("设计令牌", () => {
  it("清空 Tailwind 默认调色板和圆角，圆角只有三级", () => {
    expect(theme).toMatch(/--color-\*:\s*initial;/);
    expect(theme).toMatch(/--radius-\*:\s*initial;/);
    const radii = [...theme.matchAll(/--radius-([a-z]+):/g)].map((m) => m[1]);
    expect(radii).toEqual(["sm", "md", "lg"]);
  });

  // [文字令牌, 底色令牌, 出现在哪里]
  const pairs: Array<[string, string, string]> = [
    ["ink", "paper", "正文"],
    ["muted", "surface", "次要文字"],
    ["ink-2", "surface", "面板正文 / ghost 按钮"],
    ["white", "booth", "primary 按钮"],
    ["booth-deep", "surface", "secondary 按钮"],
    ["alert", "surface", "danger 按钮"],
    ["signal-ink", "signal-tint", "在手机上 / 警告横幅"],
    ["signal-ink", "surface", "待确认标签"],
    ["flow-ink", "flow-tint", "处理中标签 / 信息横幅"],
    ["booth-deep", "booth-tint", "已确认标签"],
    ["alert-ink", "alert-tint", "失败标签 / 危险横幅"],
    ["ink-2", "neutral-tint", "灰色提示标签"],
    ["muted", "neutral-tint", "禁用按钮文字"],
    ["muted", "paper", "页面底上的次要文字"],
  ];

  it.each(pairs)("%s 在 %s 上对比度 ≥ 4.5（%s）", (fg, bg) => {
    expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(4.5);
  });

  // 非文字元素（边框、焦点环）按 WCAG 1.4.11 要求 ≥ 3:1。
  const nonText: Array<[string, string, string]> = [
    ["line-strong", "surface", "输入框边框"],
    ["line-strong", "paper", "页面底上的输入框边框"],
    ["alert", "surface", "danger 按钮边框"],
    ["booth", "surface", "secondary 按钮边框"],
    ["flow", "surface", "焦点环"],
    ["flow", "paper", "页面底上的焦点环"],
  ];

  it.each(nonText)("%s 在 %s 上对比度 ≥ 3（%s）", (fg, bg) => {
    expect(contrast(token(fg), token(bg))).toBeGreaterThanOrEqual(3);
  });

  it("Designer 删除的 alert-line 不再存在；计时字号随视口缩放；font-num 自带等宽数字", () => {
    expect(theme).not.toMatch(/--color-alert-line/);
    expect(theme).toMatch(/--text-timer:\s*clamp\(48px,\s*9dvh,\s*72px\);/);
    expect(css).toMatch(/--font-num--font-feature-settings:\s*"tnum";/);
    expect(css).toMatch(/"Noto Sans CJK SC",\s*"Noto Sans SC"/);
  });
});

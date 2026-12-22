/**
 * 拼接类名，忽略 false/null/undefined。
 *
 * 只做字符串拼接，不做 Tailwind 冲突合并（不引入 tailwind-merge）：
 * 组件对外的 className 追加在最后，调用方不要传与组件内部冲突的工具类。
 */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

/**
 * 统一焦点环：键盘聚焦时显示流程蓝 3px 外框（visual-direction §2.1：流程蓝兼作焦点环）。
 * 颜色 outline-flow 不带 focus-visible 前缀、一直设着（QA EA-QA-09）：按钮带 transition-colors，
 * outline-color 也在过渡范围内；如果颜色只在聚焦时才设，聚焦瞬间会从 currentColor（主按钮是白字）
 * 过渡到蓝色，前 150ms 焦点环接近白色，在浅底上只有约 1.1:1。颜色常驻后，聚焦只改变宽度和样式，
 * 一出现就是流程蓝（在 surface、paper 上都 ≥ 3:1，见 tokens.test.ts）。
 * 用 focus-visible 而不是 focus：鼠标/触摸点击不出现外框，键盘用户一定能看到。
 * 注意不要再加 outline-none：Tailwind v4 的 outline-none 会把 --tw-outline-style 设成 none，
 * 连带让 focus-visible:outline-3 也画不出来（tests/ui-preview.spec.ts 覆盖了这一点）。
 */
export const focusRing = "outline-flow focus-visible:outline-3 focus-visible:outline-offset-3";

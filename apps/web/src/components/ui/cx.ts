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
 * 用 focus-visible 而不是 focus：鼠标/触摸点击不出现外框，键盘用户一定能看到。
 * 注意不要再加 outline-none：Tailwind v4 的 outline-none 会把 --tw-outline-style 设成 none，
 * 连带让 focus-visible:outline-3 也画不出来（tests/ui-preview.spec.ts 覆盖了这一点）。
 */
export const focusRing =
  "focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-flow";

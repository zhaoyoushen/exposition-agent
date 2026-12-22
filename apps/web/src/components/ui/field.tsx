import type { ReactNode } from "react";
import { cx, focusRing } from "./cx";

/**
 * 输入框外观（tokens.md §6 Input / Textarea）：白底、1.5px line-strong 边框（白底上 3.53:1，满足非文字 3:1）、
 * 圆角 md、最低 48px、字号 16px（小于 16px 时 iOS Safari 聚焦会自动放大页面）。
 * 聚焦：边框变展位绿，再加统一的流程蓝焦点环；禁用：灰底、次要文字色。
 * 导出成类名而不是组件：input、textarea、select 的属性各不相同，包一层组件只会多一套透传代码。
 */
export const inputClassName = cx(
  "block min-h-12 w-full rounded-md border-[1.5px] border-line-strong bg-surface px-3.5 py-2 text-body text-ink",
  "focus-visible:border-booth disabled:bg-neutral-tint disabled:text-ink-2",
  focusRing,
);

export type FieldProps = {
  /** 字段名，同时是输入框的可访问名称（label 包住输入框，点字段名也能聚焦）。 */
  label: ReactNode;
  /** 可选的一句说明，放在输入框下方。 */
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
};

/** 表单字段：字段名（13px 600 muted）+ 输入框 + 可选说明。 */
export function Field({ label, hint, children, className }: FieldProps) {
  return (
    <label className={cx("grid min-w-0 gap-1.5", className)}>
      <span className="text-label font-semibold text-muted">{label}</span>
      {children}
      {hint ? <span className="text-meta text-muted">{hint}</span> : null}
    </label>
  );
}

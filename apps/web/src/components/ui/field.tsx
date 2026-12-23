import { useId, type ReactNode } from "react";
import { cx, focusRing } from "./cx";

/**
 * 输入框外观（tokens.md §6 Input / Textarea）：白底、1.5px line-strong 边框（白底上 3.53:1，满足非文字 3:1）、
 * 圆角 md、最低 48px、字号 16px（小于 16px 时 iOS Safari 聚焦会自动放大页面）。
 * 聚焦：边框变展位绿，再加统一的流程蓝焦点环；禁用：灰底、次要文字色。
 * 出错（`aria-invalid="true"`）：2px `alert` 边框，聚焦时也保持红色（EA-20，tokens.md §6“表单校验”）。
 * 出错样式挂在 aria-invalid 上而不是另一个类名：读屏状态和外观来自同一个属性，不会一个改了另一个忘了。
 * 导出成类名而不是组件：input、textarea、select 的属性各不相同，包一层组件只会多一套透传代码。
 */
export const inputClassName = cx(
  "block min-h-12 w-full rounded-md border-[1.5px] border-line-strong bg-surface px-3.5 py-2 text-body text-ink",
  "focus-visible:border-booth disabled:bg-neutral-tint disabled:text-ink-2",
  "aria-invalid:border-2 aria-invalid:border-alert aria-invalid:focus-visible:border-alert",
  focusRing,
);

/** 交给输入框的可访问属性：出错时 `aria-invalid` 和指向出错说明的 `aria-describedby`。 */
export type FieldControlProps = {
  "aria-invalid"?: true;
  "aria-describedby"?: string;
};

export type FieldProps = {
  /** 字段名，同时是输入框的可访问名称（label 包住输入框，点字段名也能聚焦）。 */
  label: ReactNode;
  /** 可选的一句说明，放在输入框下方（出错说明之后）。 */
  hint?: ReactNode;
  /** 出错说明；空串或不传表示没有出错。 */
  error?: string;
  /**
   * 输入框。传函数时拿到出错相关的可访问属性（`aria-invalid`、`aria-describedby`），展开到输入框上；
   * 不需要出错状态的字段可以直接传元素。
   */
  children: ReactNode | ((control: FieldControlProps) => ReactNode);
  className?: string;
};

/**
 * 表单字段：字段名（13px 600 muted）+ 输入框 + 出错说明 + 可选说明。
 *
 * 出错说明放在 label 外面：放在里面会被并进输入框的可访问名称，读屏每次都把出错文字当成字段名读；
 * 放在外面由 `aria-describedby` 关联，读成“描述”。说明文字（hint）留在 label 里，和 EA-16 的行为一致。
 */
export function Field({ label, hint, error, children, className }: FieldProps) {
  const errorId = useId();
  const control: FieldControlProps = error
    ? { "aria-invalid": true, "aria-describedby": errorId }
    : {};
  return (
    <div className={cx("grid min-w-0 gap-1.5", className)}>
      <label className="grid min-w-0 gap-1.5">
        <span className="text-label font-semibold text-muted">{label}</span>
        {typeof children === "function" ? children(control) : children}
      </label>
      {error ? <FieldError id={errorId}>{error}</FieldError> : null}
      {hint ? <span className="text-meta text-muted">{hint}</span> : null}
    </div>
  );
}

/**
 * 字段出错说明（tokens.md §6“表单校验”，UI/UX Designer 2026-12-23）：前面一个 18px 的 `alert` 色实心圆，
 * 里面白色 12px 700 的“!”，图标和文字间距 6px，图标顶边比文字行顶低 2px；后面是 `alert-ink` 14px 文字。
 * 图标是装饰（`aria-hidden`），读屏只读文字；说明长时文字在图标右侧折行，图标不跟着折。
 * 为什么要图标：出错说明和普通说明都在字段下面，不能只靠颜色区分（WCAG 1.4.1）。
 */
export function FieldError({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="m-0 flex items-start gap-1.5 text-meta text-alert-ink">
      {/* “!”用 ::before 画（和样稿 .err-text 一样）：不进 textContent，读屏和按文字找元素都只得到说明。 */}
      <span
        aria-hidden="true"
        data-field-error-icon=""
        className="mt-0.5 grid size-4.5 shrink-0 place-items-center rounded-full bg-alert text-[12px] leading-none font-bold text-white before:content-['!']"
      />
      <span className="min-w-0">{children}</span>
    </p>
  );
}

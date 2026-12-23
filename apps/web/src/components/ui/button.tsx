import type { ButtonHTMLAttributes, MouseEvent, Ref } from "react";
import { cx, focusRing } from "./cx";
import { SpinnerIcon } from "./icons";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger" | "danger-solid";
export type ButtonSize = "md" | "lg";

/*
 * 四种用途（外观已由 Designer 确认，docs/ux/tokens.md §7.2）：
 * - primary：唯一的主操作（存下来、确认客户资料），页面上只有它用展位绿底；
 * - secondary：次要操作（存草稿）；
 * - ghost：低优先级文字按钮（取消、关闭）；
 * - danger：删除等危险操作，不和常用按钮紧挨着；
 * - danger-solid：实心红，只用于二次确认面板里的最终危险动作（EA-03 移除成员“仍然移除”，
 *   docs/ux/states.md 第 8 节 14-06）。白字在 alert 红上约 5:1，满足正文对比度。
 *
 * 为什么同时写 hover: 和 active:：Tailwind v4 的 hover: 包在 @media (hover: hover) 里，
 * 手机上不会生效；active: 才是手指按下时的反馈。hover 留给电脑。
 */
const variantClass: Record<ButtonVariant, string> = {
  primary: "bg-booth text-white hover:bg-booth-deep active:bg-booth-deep",
  secondary:
    "border-[1.5px] border-booth bg-surface text-booth-deep hover:bg-booth-tint active:bg-booth-tint",
  ghost: "bg-transparent text-ink-2 hover:bg-neutral-tint active:bg-neutral-tint",
  danger:
    "border-[1.5px] border-alert bg-surface text-alert hover:bg-alert-tint active:bg-alert-tint",
  "danger-solid": "bg-alert text-white hover:bg-alert-ink active:bg-alert-ink",
};

// md 48px 是最小触控高度；lg 56px 用于 ActionBar 和 Sheet 里的主操作，单手盲按更稳。
const sizeClass: Record<ButtonSize, string> = {
  md: "min-h-12",
  lg: "min-h-14",
};

/*
 * 禁用：不用透明度（实测文字只有 2.85:1，强光下读不出），改成灰底 + muted 文字（4.64:1）。
 * 用 enabled:/disabled: 前缀而不是在 loading 时也套禁用样式：加载中的按钮保持原色，只是不能点。
 */
// in-data-sheet-busy：Sheet busy 时面板里的其他按钮不再用原生 disabled（会丢焦点，EA-20 第 15 条），
// 而是加 aria-disabled，外观和禁用一样；正在加载的那个（aria-busy）保持原色。
const disabledClass = cx(
  "disabled:not-aria-busy:cursor-not-allowed disabled:not-aria-busy:border-neutral-tint disabled:not-aria-busy:bg-neutral-tint disabled:not-aria-busy:text-muted",
  "in-data-sheet-busy:not-aria-busy:cursor-not-allowed in-data-sheet-busy:not-aria-busy:border-neutral-tint in-data-sheet-busy:not-aria-busy:bg-neutral-tint in-data-sheet-busy:not-aria-busy:text-muted",
);

export type ButtonStyleOptions = {
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** 占满一行（手机底部操作栏里常用）。 */
  block?: boolean;
  className?: string;
};

/**
 * 返回按钮外观的类名，供 `<Link>` / `<a>` 等非 button 元素复用同一外观。
 *
 * 为什么单独导出：导航用链接、动作用按钮，语义不能混；但两者在界面上可能长得一样。
 * 类似 .NET 里把样式放进共享 Style 资源，而不是让每个控件各写一份。
 */
export function buttonClassName({
  variant = "primary",
  size = "md",
  block = false,
  className,
}: ButtonStyleOptions = {}): string {
  return cx(
    // 中文不加字距。
    "inline-flex items-center justify-center gap-2 rounded-md px-4.5 text-body font-semibold no-underline",
    "cursor-pointer transition-colors",
    disabledClass,
    focusRing,
    sizeClass[size],
    variantClass[variant],
    block && "w-full",
    className,
  );
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  ButtonStyleOptions & {
    /** React 19 把 ref 当普通属性传给函数组件，这里透传到 <button>（例如面板关上后把焦点放回来）。 */
    ref?: Ref<HTMLButtonElement>;
    /**
     * 正在处理：显示 16px 旋转圈，children 由调用方换成“正在…”文字（例如“正在保存”）。
     * 期间点击无效、aria-busy=true，但保持原底色——区分“正在处理”和“暂时不能点”，也防止重复提交。
     *
     * 使用规则（Designer 验收时确定）：
     * - 占满一行（block 或网格单元）的按钮可以随时用；非整行的按钮只在独占一行或位于一行最右侧时用，
     *   避免宽度变化把同一行的其他按钮挤动；
     * - ghost 按钮（如“取消”）永远不显示加载态；
     * - “正在…”文字最多比原文字多 2 个字（例如“保存”→“正在保存”），宽度基本不变。
     */
    loading?: boolean;
  };

/**
 * 通用按钮。
 *
 * - 默认 `type="button"`：HTML 里 button 的默认类型是 submit，放在表单里会意外提交；
 *   需要提交时显式传 `type="submit"`。
 * - loading 时不设原生 disabled：disabled 会让按钮失去焦点、读屏软件也读不到“忙碌”，
 *   所以改为 aria-disabled + 拦截点击，焦点留在原处。
 * - 只负责外观和可访问性，不管业务逻辑。
 */
export function Button({
  variant,
  size,
  block,
  className,
  type = "button",
  loading = false,
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (loading) {
      event.preventDefault();
      return;
    }
    onClick?.(event);
  };
  return (
    <button
      type={type}
      className={buttonClassName({
        variant,
        size,
        block,
        className: cx(loading && "cursor-progress", className),
      })}
      aria-busy={loading || undefined}
      aria-disabled={loading || undefined}
      onClick={handleClick}
      {...rest}
    >
      {loading ? <SpinnerIcon size="md" /> : null}
      {children}
    </button>
  );
}

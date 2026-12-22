import type { ButtonHTMLAttributes } from "react";
import { cx, focusRing } from "./cx";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

/*
 * 外观（【待 Designer 确认】）：结构定稿的是“四种用途 + 最小 48px 触控高度 + 焦点环”，
 * 具体颜色、边框、字重以后只改这张表。
 * - primary：唯一的主操作（存下来、确认客户资料），页面上只有它用展位绿底；
 * - secondary：次要操作（存草稿）；
 * - ghost：低优先级文字按钮（取消、关闭）；
 * - danger：删除等危险操作，不和常用按钮紧挨着。
 */
const variantClass: Record<ButtonVariant, string> = {
  primary: "bg-booth text-white hover:bg-booth-deep",
  secondary: "border-[1.5px] border-booth bg-surface text-booth-deep hover:bg-booth-tint",
  ghost: "bg-transparent text-ink-2 hover:bg-neutral-tint",
  danger: "border-[1.5px] border-alert-line bg-surface text-alert hover:bg-alert-tint",
};

export type ButtonStyleOptions = {
  variant?: ButtonVariant;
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
  block = false,
  className,
}: ButtonStyleOptions = {}): string {
  return cx(
    // 48px 是方案定的最小触控高度；中文不加字距。
    "inline-flex min-h-12 items-center justify-center gap-2 rounded-md px-4.5 text-body font-semibold no-underline",
    "cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-50",
    focusRing,
    variantClass[variant],
    block && "w-full",
    className,
  );
}

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & ButtonStyleOptions;

/**
 * 通用按钮。
 *
 * - 默认 `type="button"`：HTML 里 button 的默认类型是 submit，放在表单里会意外提交；
 *   需要提交时显式传 `type="submit"`。
 * - 只负责外观和可访问性，不管加载状态和业务逻辑；忙碌时由调用方传 `disabled` 并改文字。
 */
export function Button({ variant, block, className, type = "button", ...rest }: ButtonProps) {
  return (
    <button type={type} className={buttonClassName({ variant, block, className })} {...rest} />
  );
}

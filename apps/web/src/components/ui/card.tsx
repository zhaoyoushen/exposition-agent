import type { HTMLAttributes } from "react";
import { cx } from "./cx";

export type CardProps = HTMLAttributes<HTMLElement> & {
  /**
   * 渲染成哪个元素，按语义选择：独立内容用 article，带标题的分组用 section，列表项用 li。
   * 默认 div，不给读屏软件额外的结构信息。
   */
  as?: "div" | "section" | "article" | "li";
  /** 是否带内边距。列表卡片、字段卡片由内部行自己留白，传 false。 */
  padded?: boolean;
};

/**
 * 卡片：白底 + 大圆角，靠白底和背景色区分，不加阴影（visual-direction §2.5）。
 * 外观已由 Designer 确认。用作可点击的列表行时的按下态和焦点环在 EA-19 再加。
 */
export function Card({ as: Tag = "div", padded = true, className, ...rest }: CardProps) {
  return (
    <Tag
      className={cx("overflow-hidden rounded-lg bg-surface text-ink", padded && "p-4", className)}
      {...rest}
    />
  );
}

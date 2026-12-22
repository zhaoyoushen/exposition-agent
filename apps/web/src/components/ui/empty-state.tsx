import type { ReactNode } from "react";
import { cx } from "./cx";

export type EmptyStateProps = {
  /** 一句话说明为什么是空的，例如“这个展会还没有客户”。 */
  title: ReactNode;
  /** 可选的补充说明。 */
  description?: ReactNode;
  /** 一个行动按钮，告诉用户下一步做什么（例如“说一位客户”）。 */
  action?: ReactNode;
  /** 标题的标题级别，跟随所在页面的大纲；默认 h2。 */
  headingLevel?: 2 | 3;
  className?: string;
};

/**
 * 空状态：一句话说明 + 一个行动按钮，不加插画（visual-direction §2.5）。
 * 外观已由 Designer 确认：标题 18px 粗体（页面的主信息，比正文大一级），说明 14px muted。
 * 出错时的可选图标（兼作“读取失败”块）在后续故事加。
 */
export function EmptyState({
  title,
  description,
  action,
  headingLevel = 2,
  className,
}: EmptyStateProps) {
  const Heading = headingLevel === 2 ? "h2" : "h3";
  return (
    <div className={cx("grid justify-items-center gap-3 px-4 py-10 text-center", className)}>
      <Heading className="m-0 text-title font-bold text-ink">{title}</Heading>
      {description ? <p className="m-0 max-w-xs text-meta text-muted">{description}</p> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
}

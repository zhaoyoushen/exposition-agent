import type { ReactNode } from "react";

/**
 * 验证码相关页面的版式（EA-SEC-06，样稿 26）：左对齐、24px 标题、按钮成组，和 /join 结果页一样。
 * 页眉页脚由外层的 PublicFrame 提供。
 */
export function AuthPage({
  title,
  icon = false,
  children,
}: {
  title: string;
  /** 标题上面的蓝色信息图标（旧链接的说明页）。 */
  icon?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="font-sans text-body text-ink">
      <main className="mx-auto grid w-full max-w-xl gap-3 px-6 pt-8 pb-10 text-ink-2">
        {icon ? (
          <span
            aria-hidden="true"
            className="grid size-11 place-items-center rounded-full bg-flow-tint text-title font-bold text-flow-ink"
          >
            i
          </span>
        ) : null}
        <h1 className="m-0 text-name font-bold text-ink">{title}</h1>
        {children}
      </main>
    </div>
  );
}

/** 字段名：15px 600 墨色（样稿 26 的 .fld label）。 */
export const authLabelClassName = "text-[15px] font-semibold text-ink";
/** 提交中锁住的输入框：保持白底墨字，填的内容照样看得清（样稿 26-03、26-08、26-16）。 */
export const lockedInputClassName = "disabled:bg-surface disabled:text-ink disabled:opacity-100";

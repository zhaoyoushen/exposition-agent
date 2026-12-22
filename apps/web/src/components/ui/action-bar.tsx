import type { ReactNode } from "react";
import { cx } from "./cx";

export type ActionBarProps = {
  /** 给读屏软件的区域名，例如“确认操作”。ActionBar 是一个 region 地标，必须有名字。 */
  label: string;
  children: ReactNode;
  className?: string;
};

/**
 * 底部固定操作栏：主操作放在拇指区（visual-direction §2.3）。
 *
 * - 用 sticky 而不是 fixed：栏位留在文档流里，滚动时贴住视口底部，内容短时紧跟在内容后面，
 *   页面不需要再猜它的高度去补 padding-bottom，也就不会遮住最后一个输入框。
 *   要求：放在页面主内容的最后一个子元素位置（祖先元素不能 overflow:hidden）。
 * - 底部内边距加上 env(safe-area-inset-bottom)：iPhone 的 Home 指示条区域不放按钮。
 *   只有 viewport 设置 viewport-fit=cover 时这个值才非 0，否则等于 0，不影响其他设备。
 * - 多个按钮时由调用方决定排列，组件只负责定位和留白。两个按钮用 `grid grid-cols-[8rem_1fr] gap-2`：
 *   次操作固定 128px，放得下“旋转圈 + 4 个汉字”（1:2 分栏在 360px 宽时只剩约 68px，“正在保存”会折成三行），
 *   主操作在 360px 宽时仍有约 184px。
 *
 * 键盘弹出时不被遮挡的效果要在 EA-04 真机上验证（iOS Safari、Android Chrome），这里没有测过。
 * 外观已由 Designer 确认；栏里的主操作用 Button size="lg"（56px）。
 * sticky 被接受的前提（EA-16 外壳负责）：页面容器 `flex min-h-dvh flex-col`、内容区 `flex-1`、
 * ActionBar 是该容器最后一个子元素；有 ActionBar 的页面不显示底部导航和旧页脚。
 * 否则内容不满一屏时，栏会紧跟内容悬在屏幕中间。
 */
export function ActionBar({ label, children, className }: ActionBarProps) {
  return (
    <section
      aria-label={label}
      className={cx(
        "sticky bottom-0 z-10 border-t border-line bg-surface px-4 pt-2.5",
        "pb-[calc(env(safe-area-inset-bottom)+0.75rem)]",
        className,
      )}
    >
      <div className="mx-auto grid w-full max-w-xl gap-2">{children}</div>
    </section>
  );
}

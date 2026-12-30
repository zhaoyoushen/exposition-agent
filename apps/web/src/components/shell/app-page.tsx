"use client";

import Link from "next/link";
import { useRef, type MouseEvent, type ReactNode } from "react";
import { cx, focusRing } from "../ui/cx";
import { useStickyScrollPadding } from "./use-sticky-scroll-padding";

export type AppPageProps = {
  /** 页面顶部：带底部导航的页面放顶部上下文条（TopBar），其他页面放返回条（BackBar）。 */
  header?: ReactNode;
  children: ReactNode;
  /**
   * 页面底部的贴边栏，二选一：底部导航（BottomNav）或操作栏（ActionBar）。
   * 两者都要求是页面容器的最后一个子元素，所以只开放这一个位置。
   */
  footer?: ReactNode;
  className?: string;
};

/**
 * 已登录页面的骨架。ActionBar 用 sticky 贴底，Designer 接受它的三个条件（tokens.md §7.3）都在这里保证：
 *
 * 1. 页面容器 `flex min-h-dvh flex-col`、内容区 `flex-1`、底部栏是容器最后一个子元素——
 *    内容少时内容区撑满，底部栏落在视口最底部；内容多时底部栏贴着视口底边随页面滚动；
 * 2. 一个页面只有一个 footer：放了 ActionBar 就没有底部导航，也没有旧页脚（旧页脚只在未登录路由组里）；
 * 3. 骨架和它的祖先（html、body、根布局）都没有 overflow-hidden，否则 sticky 会失效。
 *
 * 用 dvh 而不是 vh：手机浏览器地址栏伸缩时 vh 不变，会让底部栏被地址栏挡住一截。
 * 键盘焦点不被贴边栏盖住：按栏的实际高度设置文档的 scroll-padding（useStickyScrollPadding）。
 */
export function AppPage({ header, children, footer, className }: AppPageProps) {
  const ref = useRef<HTMLDivElement>(null);
  useStickyScrollPadding(ref);
  return (
    <div
      ref={ref}
      className="group/page flex min-h-dvh flex-col bg-paper font-sans text-body text-ink"
    >
      {header}
      <main className={cx("mx-auto w-full max-w-xl flex-1 px-4 pt-3 pb-6", className)}>
        {children}
      </main>
      {footer}
    </div>
  );
}

/**
 * 没有底部导航的页面（详情、表单）顶部的返回条：只有返回链接，不放页面标题——标题是正文里的 h1，
 * 避免重复（tokens.md §6 BackBar）。读屏名称是“返回某某”（例如“返回我的”，EA-20 第 16 条），
 * 不然只读出“我的”，听不出这是返回。
 * 返回用链接而不是 history.back()：从书签或分享链接直接打开时没有上一页，链接总能回到固定位置。
 *
 * - ``title``：邮件页的页头写页面标题而不是返回目标（EA-10）；这时返回链接只有“‹”，读屏仍读“返回某某”；
 * - ``trailing``：放在右端的内容（核对页的“待确认”标签，states.md §3.1）；
 * - ``onNavigate``：点返回时先交给页面（核对页有没保存的修改时拦下来，打开“未保存离开”面板，D-01）；
 *   调用 ``event.preventDefault()`` 就不跳转。
 */
export function BackBar({
  href,
  label,
  title,
  trailing,
  onNavigate,
}: {
  href: string;
  label: string;
  title?: string;
  trailing?: ReactNode;
  onNavigate?: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <header className="sticky top-0 z-10 border-b border-line bg-paper pt-[env(safe-area-inset-top)]">
      <div className="mx-auto flex min-h-14 w-full max-w-xl items-center gap-2 px-2">
        <Link
          href={href}
          onClick={onNavigate}
          aria-label={`返回${label}`}
          className={cx(
            "inline-flex min-h-11 min-w-11 shrink-0 items-center gap-1 rounded-md px-2 text-body font-semibold text-booth-deep",
            focusRing,
          )}
        >
          <span aria-hidden="true">‹</span>
          {title ? null : label}
        </Link>
        {title ? <h1 className="m-0 min-w-0 truncate text-title font-bold">{title}</h1> : null}
        {trailing ? (
          <div className="ml-auto flex shrink-0 items-center pr-2">{trailing}</div>
        ) : null}
      </div>
    </header>
  );
}

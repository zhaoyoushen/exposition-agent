"use client";

import { useEffect, type RefObject } from "react";

/** 外壳提供的两个 CSS 变量：顶部栏、底部栏（底部导航或 ActionBar）的实际高度。 */
export const SHELL_TOP_VAR = "--shell-top-bar-height";
export const SHELL_BOTTOM_VAR = "--shell-bottom-bar-height";

/**
 * 让键盘焦点不被贴边栏盖住（Designer M3，tokens.md §7.3 条件 4）：外壳在 `<html>` 上设置两个变量，
 * globals.css 里真正滚动的元素（整个文档 `<html>`，页面没有内层滚动容器）用它们作
 * `scroll-padding-top/bottom`。值等于页面顶部条和底部导航或操作栏的实际高度——哪种底栏由页面决定，
 * 变量值随之不同。
 *
 * 为什么量高度而不是写死：顶部条和底部栏的高度里已经包含 `env(safe-area-inset-*)`，
 * 随设备、横竖屏和按钮行数变化；用 ResizeObserver 跟着变，不会算错。
 * 浏览器在 Tab 把焦点移到被栏挡住的控件时，会按 scroll-padding 把它滚到栏外面。
 *
 * 只认 AppPage 容器的第一个和最后一个子元素（顶部栏、底部栏），且它们必须是 sticky 的；
 * 不是 sticky 时对应方向的值为 0。卸载时删除变量（回到 0）。
 *
 * scroll-padding 不够的地方（QA EA-QA-10）：多行文本框聚焦时，浏览器只把光标所在的那一行滚进来，
 * 文本框下半截仍在底部导航下面。所以再监听键盘造成的 focusin：控件放得下时整块滚到两条栏之间
 * （各留 FOCUS_MARGIN），放不下时让它的上沿贴着顶部栏下方。只处理键盘焦点（最近一次输入是按键）——
 * 手指点输入框时手机会弹出软键盘并自己调整视口，这部分归 EA-04 真机验收，这里不干预。
 */
export function useStickyScrollPadding(containerRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const root = document.documentElement;
    const restore = () => {
      root.style.removeProperty(SHELL_TOP_VAR);
      root.style.removeProperty(SHELL_BOTTOM_VAR);
    };
    const stickyHeight = (element: Element | null) =>
      element instanceof HTMLElement &&
      element.tagName !== "MAIN" &&
      getComputedStyle(element).position === "sticky"
        ? element.getBoundingClientRect().height
        : 0;
    const update = () => {
      root.style.setProperty(SHELL_TOP_VAR, `${stickyHeight(container.firstElementChild)}px`);
      root.style.setProperty(SHELL_BOTTOM_VAR, `${stickyHeight(container.lastElementChild)}px`);
    };
    update();
    // jsdom 等没有 ResizeObserver 的环境只设置一次。
    if (typeof ResizeObserver === "undefined") return restore;
    const observer = new ResizeObserver(update);
    for (const element of [container.firstElementChild, container.lastElementChild])
      if (element) observer.observe(element);
    // 底部栏可能晚一步出现（例如展会读完后才显示的操作栏），子元素变化时重新挂观察。
    const children = new MutationObserver(() => {
      observer.disconnect();
      for (const element of [container.firstElementChild, container.lastElementChild])
        if (element) observer.observe(element);
      update();
    });
    children.observe(container, { childList: true });

    let keyboard = false;
    const onKey = () => {
      keyboard = true;
    };
    const onPointer = () => {
      keyboard = false;
    };
    const onFocus = (event: FocusEvent) => {
      const target = event.target;
      if (!keyboard || !(target instanceof HTMLElement)) return;
      const header = container.firstElementChild;
      const footer = container.lastElementChild;
      // 没有底部栏的页面（客户详情）最后一个子元素就是 <main>：不能把它当底部栏而跳过正文控件。
      const bar = (element: Element | null) => element !== null && element.tagName !== "MAIN";
      if ((bar(header) && header?.contains(target)) || (bar(footer) && footer?.contains(target)))
        return;
      // 等浏览器自己的“滚进视口”做完再修正。
      requestAnimationFrame(() =>
        revealBetweenBars(target, stickyHeight(header), stickyHeight(footer)),
      );
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointer, true);
    container.addEventListener("focusin", onFocus);
    return () => {
      observer.disconnect();
      children.disconnect();
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointer, true);
      container.removeEventListener("focusin", onFocus);
      restore();
    };
  }, [containerRef]);
}

/** 聚焦控件和顶部栏、底部栏之间至少留的距离（Designer：scroll-padding 两端各加 8px，与 globals.css 一致）。 */
export const FOCUS_MARGIN = 8;

/**
 * 把控件整块滚到两条栏之间。topBar/bottomBar 是栏高（sticky 栏贴在视口上下沿）。
 * 控件比可用高度还高时，让上沿露出（读到开头比看到结尾更重要）。
 */
export function revealBetweenBars(element: HTMLElement, topBar: number, bottomBar: number): void {
  const rect = element.getBoundingClientRect();
  const top = topBar + FOCUS_MARGIN;
  const bottom = window.innerHeight - bottomBar - FOCUS_MARGIN;
  let delta = 0;
  if (rect.height > bottom - top || rect.top < top) delta = rect.top - top;
  else if (rect.bottom > bottom) delta = rect.bottom - bottom;
  if (Math.abs(delta) >= 1) window.scrollBy({ top: delta, behavior: "instant" });
}

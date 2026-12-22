"use client";

import { useEffect, type RefObject } from "react";

/**
 * 让键盘焦点不被贴边栏盖住（Designer M3）：在滚动容器（整个文档 `<html>`）上设置
 * `scroll-padding-top/bottom`，值等于页面顶部条、底部导航或操作栏的实际高度。
 *
 * 为什么量高度而不是写死：顶部条和底部栏的高度里已经包含 `env(safe-area-inset-*)`，
 * 随设备、横竖屏和按钮行数变化；用 ResizeObserver 跟着变，不会算错。
 * 浏览器在 Tab 把焦点移到被栏挡住的控件时，会按 scroll-padding 把它滚到栏外面。
 *
 * 只认 AppPage 容器的第一个和最后一个子元素（顶部栏、底部栏），且它们必须是 sticky 的；
 * 不是 sticky 时对应方向的 padding 为 0。卸载时恢复原值。
 */
export function useStickyScrollPadding(containerRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const root = document.documentElement;
    const previous = {
      top: root.style.scrollPaddingTop,
      bottom: root.style.scrollPaddingBottom,
    };
    const stickyHeight = (element: Element | null) =>
      element instanceof HTMLElement &&
      element.tagName !== "MAIN" &&
      getComputedStyle(element).position === "sticky"
        ? element.getBoundingClientRect().height
        : 0;
    const update = () => {
      root.style.scrollPaddingTop = `${stickyHeight(container.firstElementChild)}px`;
      root.style.scrollPaddingBottom = `${stickyHeight(container.lastElementChild)}px`;
    };
    update();
    // jsdom 等没有 ResizeObserver 的环境只设置一次。
    if (typeof ResizeObserver === "undefined")
      return () => {
        root.style.scrollPaddingTop = previous.top;
        root.style.scrollPaddingBottom = previous.bottom;
      };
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
    return () => {
      observer.disconnect();
      children.disconnect();
      root.style.scrollPaddingTop = previous.top;
      root.style.scrollPaddingBottom = previous.bottom;
    };
  }, [containerRef]);
}

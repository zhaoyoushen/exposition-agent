"use client";

import { useEffect } from "react";

/** 所有标签标题的后缀，和根布局 metadata 的 title.template 一致。 */
export const APP_TITLE = "展会线索助手";

/** “页面 · 展会线索助手”；没有页面名时只有应用名。 */
export function documentTitle(page: string | null | undefined): string {
  return page ? `${page} · ${APP_TITLE}` : APP_TITLE;
}

/**
 * 网页标签标题跟着页面内容更新（EA-20 第 5 条）。
 *
 * 已登录页面的内容（展会名、加入哪个团队）要读完接口才知道，静态的 `metadata` 写不出来，
 * 所以在浏览器里设置 `document.title`；内容变了（例如读到展会名、换了当前展会）就重设。
 * 未登录的静态页面直接用 Next 的 `metadata`（服务端渲染就有标题）。
 * 不在卸载时恢复：下一页会设置自己的标题，恢复反而会让标题闪一下旧值。
 * 同一时刻只应有一个组件调用它（带底部导航的页面由 (tabs) 布局里的 TabTitle 统一调用）。
 */
export function useDocumentTitle(page: string | null | undefined): void {
  useEffect(() => {
    const title = documentTitle(page);
    document.title = title;
    // Next.js 对动态渲染的页面“流式”插入 metadata（node_modules/next/dist/docs …/14-metadata-and-og-images.md
    // “Streaming metadata”）：根布局的默认标题可能在这个 effect 之后才写进 <head>，把这里设的标题盖掉。
    // 所以盯住 <head>，标题被改成别的就改回来；页面换了（卸载或 page 变了）就停止。
    const observer = new MutationObserver(() => {
      if (document.title !== title) document.title = title;
    });
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [page]);
}

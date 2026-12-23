"use client";

import { usePathname } from "next/navigation";
import { useDocumentTitle } from "@/lib/use-document-title";
import { useShell } from "./shell-provider";

/** 带底部导航的页面各自的名字；记录、待处理、客户属于当前展会，标题里带上展会名。 */
const TABS: { match: RegExp; label: string; withExhibition: boolean }[] = [
  { match: /^\/record$/, label: "记录", withExhibition: true },
  { match: /^\/inbox$/, label: "待处理", withExhibition: true },
  { match: /^\/leads$/, label: "客户", withExhibition: true },
  { match: /^\/me\/exhibitions$/, label: "我的展会", withExhibition: false },
  { match: /^\/me$/, label: "我的", withExhibition: false },
];

/**
 * 标签页（记录、待处理、客户、我的、我的展会）的网页标题（EA-20 第 5 条）：
 * 放在 (tabs) 布局里统一设置，不改各页面组件；当前展会换了，标题跟着换。
 */
export function TabTitle() {
  const pathname = usePathname();
  const { current } = useShell();
  const tab = TABS.find((item) => item.match.test(pathname));
  const title =
    tab && tab.withExhibition && current ? `${tab.label} · ${current.name}` : tab?.label;
  useDocumentTitle(title);
  return null;
}

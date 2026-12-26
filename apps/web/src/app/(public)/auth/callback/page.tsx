import type { Metadata } from "next";
import { OldLink } from "@/components/auth/old-link";

/** 网页标签标题（EA-20 第 5 条）：根布局的 template 补上“ · 展会线索助手”。 */
export const metadata: Metadata = { title: "这个链接不再使用" };

export default function Page() {
  return <OldLink kind="signup" />;
}

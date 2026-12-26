import type { Metadata } from "next";
import { SetPassword } from "@/components/auth/set-password";

/** 网页标签标题（EA-20 第 5 条）：根布局的 template 补上“ · 展会线索助手”。 */
export const metadata: Metadata = { title: "设置新密码" };

export default function Page() {
  return <SetPassword />;
}

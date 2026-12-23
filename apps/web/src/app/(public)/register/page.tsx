import type { Metadata } from "next";
import { AuthForm } from "@/components/auth-form";

/** 网页标签标题（EA-20 第 5 条）：根布局的 template 补上“ · 展会线索助手”。 */
export const metadata: Metadata = { title: "注册" };

export default function Page() {
  return <AuthForm mode="register" />;
}

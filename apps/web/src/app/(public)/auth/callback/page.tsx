import type { Metadata } from "next";
import { AuthForm } from "@/components/auth-form";

/** 网页标签标题（EA-20 第 5 条）。 */
export const metadata: Metadata = { title: "确认邮箱" };

export default function Page() {
  return <AuthForm mode="callback" />;
}

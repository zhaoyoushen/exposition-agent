import type { Metadata } from "next";
import { AuthForm } from "@/components/auth-form";
import { LoginDeviceNotice } from "@/components/device/login-device";

/** 网页标签标题（EA-20 第 5 条）：根布局的 template 补上“ · 展会线索助手”。 */
export const metadata: Metadata = { title: "登录" };

export default function Page() {
  return (
    <>
      <LoginDeviceNotice />
      <AuthForm mode="login" />
    </>
  );
}

import { PublicFrame } from "@/components/public-frame";

/**
 * 未登录路由组（三层布局的第二层）：介绍页、登录、注册、找回密码、邮件回调和开发页。
 * 旧的页眉页脚只留在这里（和 /join 的未登录状态，见 PublicFrame）；这些页面的样式迁移归 EA-20。
 * 路由组名 (public) 不出现在网址里。
 */
export default function PublicLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <PublicFrame>{children}</PublicFrame>;
}

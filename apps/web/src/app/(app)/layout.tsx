import { AppShellRoot } from "@/components/shell/shell-provider";

/**
 * 已登录路由组（三层布局的第三层）：确认登录并提供外壳的全局状态（本人和团队、当前展会、同步状态）。
 * 这一层不画任何界面，顶部条和底部导航在子路由组 (tabs) 里——
 * 详情页、表单页属于“带 ActionBar 的页面”，不显示底部导航（tokens.md §7.3 条件 2），
 * 用路由组区分比在布局里判断网址更直接，也不会漏掉新页面。
 */
export default function AppLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <AppShellRoot>{children}</AppShellRoot>;
}

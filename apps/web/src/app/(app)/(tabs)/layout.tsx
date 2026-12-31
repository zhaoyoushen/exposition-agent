import { TabsFrame } from "@/components/shell/tabs-frame";

/**
 * 带底部导航的页面（记录、待处理、客户、我的）：顶部上下文条 + 内容 + 底部导航。
 * 这里的页面不能再放 ActionBar：需要固定操作栏的表单页放在 (tabs) 外面（例如 /me/exhibitions/new）。
 * 这台手机上这个账号还没做过上手引导时，先出引导（EA-21，`TabsFrame` 里的 `OnboardingGate`）。
 */
export default function TabsLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <TabsFrame>{children}</TabsFrame>;
}

import { AppPage } from "@/components/shell/app-page";
import { BottomNav } from "@/components/shell/bottom-nav";
import { FlashNotice } from "@/components/shell/flash-notice";
import { TabTitle } from "@/components/shell/tab-title";
import { TopBar } from "@/components/shell/top-bar";

/**
 * 带底部导航的页面（记录、待处理、客户、我的）：顶部上下文条 + 内容 + 底部导航。
 * 这里的页面不能再放 ActionBar：需要固定操作栏的表单页放在 (tabs) 外面（例如 /me/exhibitions/new）。
 */
export default function TabsLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <AppPage header={<TopBar />} footer={<BottomNav />}>
      <TabTitle />
      <FlashNotice />
      {children}
    </AppPage>
  );
}

"use client";

import type { ReactNode } from "react";
import { OnboardingGate } from "../onboarding/onboarding-gate";
import { AppPage } from "./app-page";
import { BottomNav } from "./bottom-nav";
import { FlashNotice } from "./flash-notice";
import { useShell } from "./shell-provider";
import { TabTitle } from "./tab-title";
import { TopBar } from "./top-bar";

/**
 * (tabs) 布局的内容：外面一层 `OnboardingGate`（EA-21）。引导出现时整页换成引导，
 * 顶部条和底部导航都不画（引导页有自己的操作栏，tokens.md §7.3：有 ActionBar 的页面不显示底部导航）。
 */
export function TabsFrame({ children }: { children: ReactNode }) {
  const { userId } = useShell();
  return (
    <OnboardingGate userId={userId}>
      <AppPage header={<TopBar />} footer={<BottomNav />}>
        <TabTitle />
        <FlashNotice />
        {children}
      </AppPage>
    </OnboardingGate>
  );
}

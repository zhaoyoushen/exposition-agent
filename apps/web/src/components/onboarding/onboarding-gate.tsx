"use client";

/**
 * 决定带底部导航的页面（记录、待处理、客户、我的）前面要不要先出上手引导（EA-21；states.md §7）。
 *
 * 规则（架构师 2026-12-30）：
 * - “引导做过”的标记按账号记在这台手机上（`lib/onboarding.ts`），读它是异步的。读出来之前只显示
 *   “正在读取…”，**不先画首页再换成引导**；
 * - 标记读不出来（手机存储坏了）：当作做过，不出引导；
 * - 只有外壳数据是**刚从网络读到的**才出引导：第 1 步要不要出，看的是团队里有没有展会。离线打开
 *   （外壳用的是手机上的副本）不出，而且这次打开期间之后也不出（见 `holdBackOnboarding`），下次打开再说；
 * - 外壳读取失败：照常显示页面自己的“读取失败”，不出引导；重新读取成功后再出；
 * - 引导里用第 2 步的按钮离开：记下标记，回到“记录”首页。
 *
 * - 读到过“做过”之后，这次打开期间不再读（`onboardingKnownDone`）：从详情页、表单页回到标签页时
 *   直接画页面，不闪“正在读取…”，列表的滚动位置也不丢。
 *
 * 引导是就地画出来的，不换网址：这样没有“先到首页再跳走”的一闪，浏览器“返回”也不会回到引导。
 */
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import {
  holdBackOnboarding,
  noteOnboardingDone,
  onboardingDoneKey,
  onboardingHeldBack,
  onboardingKnownDone,
  readMark,
  setMark,
} from "@/lib/onboarding";
import { useShell } from "../shell/shell-provider";
import { Onboarding } from "./onboarding";

function Reading() {
  return (
    <main className="grid min-h-dvh place-items-center bg-paper px-4 font-sans text-body text-ink-2">
      <p role="status">正在读取…</p>
    </main>
  );
}

export function OnboardingGate({ userId, children }: { userId: string; children: ReactNode }) {
  const { status, offline } = useShell();
  const router = useRouter();
  const pathname = usePathname();
  // null：还没读出来。这次打开期间读到过“做过”就直接用（换页回来不再闪“正在读取…”）。
  const [done, setDone] = useState<boolean | null>(() =>
    onboardingKnownDone(userId) ? true : null,
  );

  useEffect(() => {
    if (onboardingKnownDone(userId)) return;
    let active = true;
    void readMark(onboardingDoneKey(userId)).then((value) => {
      if (value) noteOnboardingDone(userId);
      if (active) setDone(value);
    });
    return () => {
      active = false;
    };
  }, [userId]);

  const fromSnapshot = status === "ready" && offline;
  useEffect(() => {
    if (done === false && fromSnapshot) holdBackOnboarding(userId);
  }, [done, fromSnapshot, userId]);

  if (done === null) return <Reading />;
  if (done || fromSnapshot || onboardingHeldBack(userId) || status === "error") return children;
  if (status === "loading") return <Reading />;
  return (
    <Onboarding
      onLeave={() => {
        void setMark(onboardingDoneKey(userId)).then(() => {
          noteOnboardingDone(userId);
          setDone(true);
          if (pathname !== "/record") router.replace("/record");
        });
      }}
    />
  );
}

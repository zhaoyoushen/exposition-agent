"use client";

import { usePathname } from "next/navigation";
import { useLayoutEffect } from "react";
import { clearSignup } from "@/lib/pending-signup";

/**
 * 离开加入流程时清掉内存里刚注册的邮箱和密码（EA-03b 第 26 条，架构师 2026-12-23 细化；S8，EA-20 第 14 条）。
 *
 * “离开”= 另一个路由已经替换了注册等待页（/join）：从那一刻起内存里的注册信息必须是空的，
 * 最晚在新页面第一次绘制之前清掉。所以放在根布局里一个一直挂着的组件上，在路径变化的
 * `useLayoutEffect` 里同步清掉——layout effect 在 React 提交新页面之后、浏览器绘制之前运行。
 * 原来写在等待页卸载后的定时器里，晚于新页面的绘制：新页面一出现就后退，/join 已经重新挂载，
 * 清理被跳过，回到的等待页还拿着密码（QA EA-QA-14 r2：WebKit 20 次里 6 次）。
 *
 * 不算离开的情况：在新页面替换等待页之前被取消的导航（路径没变，这里不运行）；/join 内部只改 #
 * 片段（路径不变）；开发模式 StrictMode 的“卸载再挂载”（不改路径）。从注册页到 /join 时路径是 /join，
 * 不清。其余清理时机不变（登录成功、发现已登录、重新注册、换一个账号，见 pending-signup.ts）。
 *
 * .NET 类比：像在路由器的 Navigated 事件里同步清掉一个静态字段，而不是在页面的 Dispose 里异步清。
 */
export function SignupRouteGuard() {
  const pathname = usePathname();
  useLayoutEffect(() => {
    if (pathname !== "/join") clearSignup();
  }, [pathname]);
  return null;
}

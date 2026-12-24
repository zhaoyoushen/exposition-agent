"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";

/** 守卫条目在 history.state 里的标记。 */
const GUARD = "__eaLeaveGuard";

function onGuard(): boolean {
  const state = window.history.state as Record<string, unknown> | null;
  return Boolean(state && state[GUARD]);
}

/**
 * 有没保存的修改时拦下浏览器后退（D-01，QA EA-QA-23：同一文档内的后退——安卓返回键、iOS 滑动返回、
 * 浏览器后退按钮——原来直接离开，修改丢失）。
 *
 * 做法：有修改时在历史里多放一条同一地址的“守卫条目”。后退只会退掉这一条（地址不变、页面不离开），
 * 我们在 popstate 里发现后打开离开面板，并立刻再放一条守卫，所以面板开着时再按后退也只是留在原地，
 * “留在这里”之后再按后退会再次打开面板。
 * - 离开（“不保存，离开”，或“存草稿再离开”存成功）：一次退两条（守卫 + 本页），到后退本来要去的地方；
 * - 修改没了（存成功、改回原值）：把守卫条目悄悄退掉，没修改时一次后退就离开，不会多一条历史；
 * - 用应用内链接离开（返回条、确认成功后去待处理）：用 replace 盖掉守卫条目，不在历史里留下多余的一条。
 *
 * 守卫条目带着 Next.js 自己的 history.state（复制当前的），Next 的 popstate 处理只当作回到同一页面，
 * 不会整页刷新。刷新、关标签页仍由 beforeunload 处理（页面另外注册）。
 *
 * .NET 类比：浏览器没有可以取消的“导航前”事件（像 WPF NavigationService.Navigating 那样
 * 设 Cancel=true），只能先让后退发生在我们放的这一条上，再决定要不要真的离开。
 */
export function useBackGuard(active: boolean, onBack: () => void) {
  const router = useRouter();
  const armed = useRef(false);
  // 我们自己调用的 history.back() 引起的 popstate，不当作用户后退。
  const silent = useRef(0);
  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  });

  const arm = useCallback(() => {
    if (armed.current) return;
    window.history.pushState(
      { ...((window.history.state as object | null) ?? {}), [GUARD]: true },
      "",
      window.location.href,
    );
    armed.current = true;
  }, []);

  const disarm = useCallback(() => {
    if (!armed.current) return;
    armed.current = false;
    if (onGuard()) {
      silent.current += 1;
      window.history.back();
    }
  }, []);

  useEffect(() => {
    if (active) arm();
    else disarm();
  }, [active, arm, disarm]);

  useEffect(() => {
    const onPop = () => {
      if (silent.current) {
        silent.current -= 1;
        return;
      }
      if (!armed.current || onGuard()) return;
      // 用户后退退掉了守卫条目：页面没离开。马上再放一条，再让页面打开离开面板。
      armed.current = false;
      arm();
      onBackRef.current();
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [arm]);

  /** 按后退本来要去的地方离开（守卫条目 + 本页一起退掉）。没有上一页时退回到 ``fallback``。 */
  const leaveBack = useCallback(
    (fallback: string) => {
      const steps = armed.current && onGuard() ? 2 : 1;
      armed.current = false;
      const before = window.location.href;
      window.history.go(-steps);
      // 直接打开的页面没有上一页时 go() 什么都不做：等一下还在原地就去返回条的地址。
      window.setTimeout(() => {
        if (window.location.href === before) router.replace(fallback);
      }, 600);
    },
    [router],
  );

  /** 用应用内链接离开：有守卫条目时用 replace 盖掉它，否则正常 push。 */
  const leaveTo = useCallback(
    (href: string) => {
      const replace = armed.current && onGuard();
      armed.current = false;
      if (replace) router.replace(href);
      else router.push(href);
    },
    [router],
  );

  return { leaveBack, leaveTo };
}

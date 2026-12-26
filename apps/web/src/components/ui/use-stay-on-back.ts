"use client";

import { useEffect } from "react";

/** 多放的那条历史记录在 history.state 里的标记。 */
const STAY = "__eaStayOnBack";

const onStay = () => Boolean((window.history.state as Record<string, unknown> | null)?.[STAY]);

/**
 * `active` 期间浏览器后退（桌面后退按钮、iPhone 滑动返回）不离开这一页：给阻断型面板用，
 * 离开就会丢掉还没存下的内容。安卓返回键在面板开着时由对话框自己处理，不走历史记录。
 *
 * 做法：多放一条同一地址的历史记录；后退只退掉它，随即**前进**回来。用前进而不是再放一条：
 * 没有新的点按时由脚本放的记录，浏览器的后退按钮会跳过，连按就真的离开了；前进不增加记录。
 * 结束时把多放的这条退掉，之后一次后退就能离开。
 *
 * 和 `leads/use-back-guard.ts` 的区别：那个要问用户“离开还是留下”，还管滚动位置；这里只有“留下”。
 */
export function useStayOnBack(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    // 复制当前的 state：Next.js 的数据在里面，它的 popstate 处理只当作回到同一页面。
    window.history.pushState(
      { ...((window.history.state as object | null) ?? {}), [STAY]: true },
      "",
      window.location.href,
    );
    const onPop = () => {
      if (!onStay()) window.history.forward();
    };
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("popstate", onPop);
      // 已经用链接去了别的页面时，当前记录不是我们放的，不动。
      if (onStay()) window.history.back();
    };
  }, [active]);
}

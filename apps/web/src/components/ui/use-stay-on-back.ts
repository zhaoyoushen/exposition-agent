"use client";

import { useEffect, useRef } from "react";

/** 多放的那条历史记录在 history.state 里的标记。 */
const STAY = "__eaStayOnBack";

/** 现在有效的那一条；以前放的、留在历史里没退掉的不算。 */
let current: string | null = null;

/** 正停在多放的那条上。 */
export const onStay = () =>
  current !== null && (window.history.state as Record<string, unknown> | null)?.[STAY] === current;

function pushStay(): void {
  current = crypto.randomUUID();
  // 复制当前的 state：Next.js 的数据在里面，它的 popstate 处理只当作回到同一页面。
  window.history.pushState(
    { ...((window.history.state as object | null) ?? {}), [STAY]: current },
    "",
    window.location.href,
  );
}

/** 用链接或脚本换过页面以后，多放的那条已经不在脚下：还要留住时在这一页补放一条。 */
export function renewStay(): void {
  if (holds > 0 && !onStay()) pushStay();
}

/** 现在有几处要求“留在这一页”：历史里只多放一条，最后一处放开时才退掉。 */
let holds = 0;
const backListeners = new Set<() => void>();

function onPop() {
  if (onStay()) return;
  for (const listener of [...backListeners]) listener();
  // 听到后退的界面可能就此结束了（例如没有字的打字屏）：不用再留，这次后退就算数。
  if (holds === 0) return;
  // 一次退了好几步时，每前进一步又来一次 popstate，会一步步走回多放的那条。
  window.history.forward();
}

/** 放开时的那次后退还没到；没有就是 null。 */
let leaving: Promise<void> | null = null;
/** 后退一般几毫秒就到。万一没有 popstate，最多等这么久。 */
const LEAVE_MAX_MS = 1_000;

function leaveStay(): void {
  leaving = new Promise((resolve) => {
    const done = () => {
      window.removeEventListener("popstate", done);
      window.clearTimeout(timer);
      leaving = null;
      resolve();
    };
    const timer = window.setTimeout(done, LEAVE_MAX_MS);
    window.addEventListener("popstate", done);
  });
  window.history.back();
}

/**
 * 放开以后应用要自己换页面时先等它：换得太早，晚到的后退会把网址带回原来那一页，页面就停在半路
 * （EA-M1A-04：登录被拒绝、没存进手机的内容存成或放弃以后去登录页）。null：不用等。
 */
export const stayLeaving = (): Promise<void> | null => leaving;

/**
 * 从现在起浏览器后退不离开这一页，直到调用返回的函数。给生命周期比组件长的场合用（没存进手机的录音，
 * `record/unsaved-capture-host.tsx`）；组件里用下面的 `useStayOnBack`。
 *
 * 做法：多放一条同一地址的历史记录；后退只退掉它，随即**前进**回来。用前进而不是再放一条：
 * 没有新的点按时由脚本放的记录，浏览器的后退按钮会跳过，连按就真的离开了；前进不增加记录。
 * 结束时把多放的这条退掉，之后一次后退就能离开。
 *
 * 用的时候守两条规则（架构师，PR #65 的条件）：
 * 1. 不要在放开（关闭阻断面板）的同一步里换页面。放开时的 `history.back()` 是异步的，会和换页面撞在一起，
 *    把用户带离刚打开的那一页。躲不开时先等 `stayLeaving()`。
 * 2. a page that uses useBackGuard must not open its own blocking panel; the app-level holder
 *    (unsaved-capture-host.tsx) is the one allowed case, see PR #67
 */
export function stayOnBack(): () => void {
  holds += 1;
  if (holds === 1) {
    pushStay();
    window.addEventListener("popstate", onPop);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds > 0) return;
    window.removeEventListener("popstate", onPop);
    // 已经用链接去了别的页面时，当前记录不是我们放的，不动。
    if (onStay()) leaveStay();
  };
}

/**
 * `active` 期间浏览器后退（桌面后退按钮、iPhone 滑动返回）不离开这一页：给阻断型面板用，
 * 离开就会丢掉还没存下的内容。安卓返回键在面板开着时由对话框自己处理，不走历史记录。
 *
 * 和 `leads/use-back-guard.ts` 的区别：那个要问用户“离开还是留下”，还管滚动位置；这里只有“留下”。
 */
export function useStayOnBack(active: boolean): void {
  useEffect(() => {
    if (active) return stayOnBack();
  }, [active]);
}

/** 后退被留住时调用 `onBack`（例如让后退和 ✕ 走同一条路）；一次退好几步会调用多次。 */
export function useBackAttempt(onBack: (() => void) | undefined): void {
  const latest = useRef(onBack);
  useEffect(() => {
    latest.current = onBack;
  });
  useEffect(() => {
    const listener = () => latest.current?.();
    backListeners.add(listener);
    return () => void backListeners.delete(listener);
  }, []);
}

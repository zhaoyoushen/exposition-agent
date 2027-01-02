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
/** 其中有几处要求后退期间不让 Next 换页面（`keepPage`）。 */
let keepsPage = 0;
/** 已经处理过的那次 popstate：早晚两个监听都在时，一次后退只通知一次、只前进一次。 */
let handled: PopStateEvent | null = null;

function onPop(event: PopStateEvent) {
  if (onStay() || event === handled) return;
  handled = event;
  for (const listener of [...backListeners]) listener();
  // 听到后退的界面可能就此结束了（例如没有字的打字屏）：不用再留，这次后退就算数。
  if (holds === 0) return;
  // Next 看不到这次绕路，就不会卸载页面。能拦住是因为 `listenBeforeRouter` 比 Next 先注册。
  if (keepsPage > 0) event.stopImmediatePropagation();
  // 一次退了好几步时，每前进一步又来一次 popstate，会一步步走回多放的那条。
  window.history.forward();
}

/** 没有打字屏要求 `keepPage` 时什么都不做，后退照常归 Next。 */
function onEarlyPop(event: PopStateEvent) {
  if (keepsPage > 0) onPop(event);
}

/**
 * 在 Next 之前监听 popstate（`instrumentation-client.ts` 调用一次，一直留着，平时什么都不做）。
 * 必须先注册：Chromium 对 window 上的事件按注册先后调用，不管是不是捕获阶段；WebKit 才是捕获的先来。
 * 等到打字屏打开再注册，Chromium 里 Next 已经先把页面换掉了。
 */
export function listenBeforeRouter(): void {
  window.addEventListener("popstate", onEarlyPop, { capture: true });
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
 *
 * `keepPage`（EA-DEVICE-06）：内容只在这一页的组件里时用。极快地连按两次后退、或一次退好几步时，地址会先到
 * 别的页面再走回来；不拦的话 Next 这时已经把这一页卸载，走回来内容也没了。只在同一个文档里有用：退到别的
 * 网站或整页加载的页面时，整个页面都没了，拦不住。内容由外壳保管的场合不需要它。
 */
export function stayOnBack({ keepPage = false } = {}): () => void {
  holds += 1;
  if (keepPage) keepsPage += 1;
  if (holds === 1) {
    pushStay();
    window.addEventListener("popstate", onPop);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (keepPage) keepsPage -= 1;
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

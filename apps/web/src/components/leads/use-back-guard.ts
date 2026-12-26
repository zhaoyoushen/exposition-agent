"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef } from "react";

/** 守卫条目在 history.state 里的标记。 */
const GUARD = "__eaLeaveGuard";
/** 修改没了以后，等这么久还是没修改才退掉守卫条目（输入法提交时会先删拼音再插入汉字）。 */
const DISARM_DELAY_MS = 400;

/** 历史最上面是不是守卫条目。修改没了以后还会留 `DISARM_DELAY_MS`，这段时间离开也要走 `leaveTo`。 */
export function onGuard(): boolean {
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
 * - 修改没了（存成功、改回原值）：把守卫条目悄悄退掉，没修改时一次后退就离开；
 * - 用应用内链接离开（返回条、确认成功后去待处理）：用 replace 盖掉守卫条目。
 *
 * 为什么按“当前状态对齐”而不是按变化放/退（Designer 验收 a75ec9e）：history.back() 是异步的。
 * 修改“没了又有了”很快发生时（输入法先删拼音再插入汉字），原来会在退掉守卫还没完成时又放一条，
 * 浏览器把两次操作的顺序弄乱，守卫就丢了。现在：
 * - 想要的状态（`wanted`）每次渲染都按当前有没有修改更新；
 * - 自己发起的后退还没完成（`pending`）时，不再放也不再退，等那次 popstate 到了再对齐一次；
 * - 修改没了要等一小段时间（`DISARM_DELAY_MS`）还是没有才退掉守卫，又有修改就不退。
 *
 * 滚动位置（Designer 验收 a75ec9e）：同一地址的历史条目之间切换时，浏览器会按那一条记下的位置滚动
 * （Edge 跳回放守卫时的位置，WebKit 跳到顶）。页面挂载期间把 `history.scrollRestoration` 设为
 * manual，并在守卫相关的每次 popstate 之后把滚动位置恢复到 popstate 之前的值。
 *
 * 守卫条目带着 Next.js 自己的 history.state（复制当前的），Next 的 popstate 处理只当作回到同一页面，
 * 不会整页刷新。刷新、关标签页仍由 beforeunload 处理（页面另外注册）。
 *
 * .NET 类比：浏览器没有可以取消的“导航前”事件（像 WPF NavigationService.Navigating 那样
 * 设 Cancel=true），只能先让后退发生在我们放的这一条上，再决定要不要真的离开。
 */
export function useBackGuard(active: boolean, onBack: () => void) {
  const router = useRouter();
  const wanted = useRef(active);
  const armed = useRef(false);
  // 自己调用的 history.back() 还没等到 popstate。
  const pending = useRef(false);
  const disarmTimer = useRef<number | null>(null);
  // 最近一次滚动位置：popstate 之后恢复到这里（浏览器或 Next 可能在 popstate 时滚动）。
  const lastY = useRef(0);
  const leaving = useRef(false);
  const onBackRef = useRef(onBack);
  useEffect(() => {
    onBackRef.current = onBack;
  });

  const pushGuard = useCallback(() => {
    window.history.pushState(
      { ...((window.history.state as object | null) ?? {}), [GUARD]: true },
      "",
      window.location.href,
    );
    armed.current = true;
  }, []);

  /** 让历史和“想要的状态”一致。自己的后退还没完成时什么都不做，等 popstate 再来。 */
  const reconcile = useCallback(() => {
    if (pending.current || leaving.current) return;
    if (wanted.current && !armed.current) pushGuard();
    else if (!wanted.current && armed.current) {
      armed.current = false;
      if (onGuard()) {
        pending.current = true;
        window.history.back();
      }
    }
  }, [pushGuard]);

  // 每次渲染都按当前状态更新“想要的状态”：有修改立刻放守卫；没修改等一会儿还是没有才退掉。
  useEffect(() => {
    wanted.current = active;
    if (disarmTimer.current !== null) {
      window.clearTimeout(disarmTimer.current);
      disarmTimer.current = null;
    }
    if (active) reconcile();
    else
      disarmTimer.current = window.setTimeout(() => {
        disarmTimer.current = null;
        reconcile();
      }, DISARM_DELAY_MS);
  }, [active, reconcile]);

  useEffect(() => {
    const previous = window.history.scrollRestoration;
    window.history.scrollRestoration = "manual";
    lastY.current = window.scrollY;
    const onScroll = () => {
      lastY.current = window.scrollY;
    };
    const restoreScroll = (y: number) => {
      // 浏览器或 Next 可能在 popstate 之后的一两帧里滚动；两帧后再放回去。
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (Math.abs(window.scrollY - y) > 1) window.scrollTo(0, y);
        }),
      );
    };
    const onPop = () => {
      if (leaving.current) return;
      const y = lastY.current;
      if (pending.current) {
        // 自己退掉守卫条目的那次：不打开面板，恢复滚动位置，再按当前状态对齐一次。
        pending.current = false;
        restoreScroll(y);
        reconcile();
        return;
      }
      if (!armed.current || onGuard()) return;
      // 用户后退退掉了守卫条目：页面没离开。
      armed.current = false;
      restoreScroll(y);
      if (wanted.current) {
        pushGuard();
        onBackRef.current();
      } else {
        // 等待退掉守卫期间（修改刚没了）用户按了后退：当作没有修改，按后退本来的意思离开。
        leaving.current = true;
        window.history.back();
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", onPop);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", onPop);
      window.history.scrollRestoration = previous;
      if (disarmTimer.current !== null) window.clearTimeout(disarmTimer.current);
    };
  }, [pushGuard, reconcile]);

  /** 按后退本来要去的地方离开（守卫条目 + 本页一起退掉）。没有上一页时退回到 ``fallback``。 */
  const leaveBack = useCallback(
    (fallback: string) => {
      const steps = armed.current && onGuard() ? 2 : 1;
      armed.current = false;
      leaving.current = true;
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
      leaving.current = true;
      if (replace) router.replace(href);
      else router.push(href);
    },
    [router],
  );

  return { leaveBack, leaveTo };
}

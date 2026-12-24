"use client";

import { useEffect, useRef, useState } from "react";

/** 定时刷新间隔：60 秒。展位上一位客户通常聊几分钟，一分钟的延迟可以接受，也不会频繁耗电。 */
export const PENDING_REFRESH_MS = 60_000;

/**
 * “待处理”角标的数字（visual-direction §4.3）：不做服务器推送，按下面三种时机重新读取：
 *
 * 1. 挂载时读一次；
 * 2. 页面回到前台（`visibilitychange` 变成 visible，或窗口重新获得焦点）时立即读一次——
 *    用户从相机、微信切回来时看到的就是新数字；
 * 3. 页面在前台时每 `intervalMs` 读一次；在后台时不读，省电也省流量。
 *
 * 也用于首页三个数字（EA-17）：`load` 返回任意值。`load` 返回 null 表示“没有数字可显示”（例如接口还没上线），角标隐藏。
 * 读取失败时保留上一次的数字，不清零：角标是提示，不是权威数据，闪成 0 反而误导。
 *
 * .NET 类比：像在 ViewModel 里挂一个 DispatcherTimer 再订阅 Application.Activated；
 * 区别是 React 的 effect 必须在清理函数里自己解除订阅和定时器，否则组件卸载后仍在回调。
 */
export function usePendingCount<T = number>(
  load: () => Promise<T | null>,
  intervalMs: number = PENDING_REFRESH_MS,
): T | null {
  const [count, setCount] = useState<T | null>(null);
  // 用 ref 持有最新的 load，避免调用方每次渲染传入新函数时重建定时器。
  const loadRef = useRef(load);
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  useEffect(() => {
    let active = true;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || document.visibilityState === "hidden") return;
      inFlight = true;
      try {
        const value = await loadRef.current();
        if (active) setCount(value);
      } catch {
        // 保留上一次的数字。
      } finally {
        inFlight = false;
      }
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh();
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), intervalMs);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [intervalMs]);

  return count;
}

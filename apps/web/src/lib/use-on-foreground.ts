"use client";

import { useEffect, useRef } from "react";

/**
 * 页面回到前台时调用 `callback`（EA-20 第 6、13 条）：切到别的应用或标签页再回来、手机解锁后，
 * 别的设备或同事可能已经改了展会、移除了成员，所以重新读取一次。
 *
 * 只在“从隐藏变成可见”时触发（`visibilitychange`），首次加载不触发——首次读取由页面自己做。
 * 回调存在 ref 里：页面每次渲染传进来的新函数都能用上，又不用反复注册监听。
 */
export function useOnForeground(callback: () => void): void {
  const latest = useRef(callback);
  useEffect(() => {
    latest.current = callback;
  }, [callback]);
  useEffect(() => {
    const onChange = () => {
      if (document.visibilityState === "visible") latest.current();
    };
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
}

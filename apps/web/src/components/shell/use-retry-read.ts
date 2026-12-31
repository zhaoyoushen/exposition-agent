"use client";

import { useEffect, useMemo, useRef } from "react";
import { backoff, classify, limitWait, type SyncError } from "@/lib/local-queue/sync";

/** 刚自动读过之后这么久内不因为事件再读：恢复联网和回到前台常常同时发生，只读一次。 */
export const EVENT_GAP_MS = 1000;

export type RetryRead = {
  /** 这次没读到：安排下一次。 */
  failed: (error: unknown) => void;
  /** 读到了，或用户自己点了“重新读取”：取消安排，下次失败重新数。 */
  done: () => void;
  /** 上一次没读到，正等着再读。 */
  waiting: () => boolean;
};

/**
 * 打开时没读到账号和展会，之后自己再读（EA-M1A-01，QA EA-QA-46）。
 *
 * 输入 `read`：开始读一次（不等结果），必须是稳定的函数；调用方读完后调 `failed` 或 `done`。
 * 什么时候读：
 * - 按本机队列的退避表：5 秒、30 秒、2 分钟，之后每 10 分钟；429 按 `Retry-After` 等；
 * - 回到前台、恢复联网（`online` 事件）时立即读，并从 5 秒重新数起；429 还没等满时不读。
 * 页面在后台时到点也不读，等回到前台。`done` 之后、第一次 `failed` 之前什么都不做。
 *
 * .NET 类比：像一个手写的 Polly 等待重试策略，外加两个能提前唤醒它的事件；区别是没有后台线程，
 * 只是浏览器的定时器，页面冻结时它也停。
 */
export function useRetryRead(read: () => void): RetryRead {
  const state = useRef({
    waiting: false,
    failures: 0,
    /** 429 要等到什么时候（毫秒时刻）；0 = 没有在等。 */
    limitedUntil: 0,
    justRead: false,
    timer: undefined as number | undefined,
    gap: undefined as number | undefined,
  });

  const control = useMemo(() => {
    const start = () => {
      const s = state.current;
      window.clearTimeout(s.timer);
      window.clearTimeout(s.gap);
      s.limitedUntil = 0;
      s.justRead = true;
      s.gap = window.setTimeout(() => (s.justRead = false), EVENT_GAP_MS);
      read();
    };
    return {
      failed: (error: unknown) => {
        const s = state.current;
        s.waiting = true;
        s.failures += 1;
        const limited = classify(error) === "limited";
        const wait = limited
          ? limitWait((error as SyncError).retryAfter, s.failures)
          : backoff(s.failures);
        s.limitedUntil = limited ? Date.now() + wait : 0;
        window.clearTimeout(s.timer);
        s.timer = window.setTimeout(() => {
          s.limitedUntil = 0;
          if (document.visibilityState === "visible") start();
        }, wait);
      },
      done: () => {
        const s = state.current;
        window.clearTimeout(s.timer);
        s.waiting = false;
        s.failures = 0;
        s.limitedUntil = 0;
      },
      waiting: () => state.current.waiting,
      wake: () => {
        const s = state.current;
        if (!s.waiting || s.justRead || document.visibilityState !== "visible") return;
        if (Date.now() < s.limitedUntil) return;
        s.failures = 0;
        start();
      },
    };
  }, [read]);

  useEffect(() => {
    const s = state.current;
    document.addEventListener("visibilitychange", control.wake);
    window.addEventListener("online", control.wake);
    return () => {
      document.removeEventListener("visibilitychange", control.wake);
      window.removeEventListener("online", control.wake);
      window.clearTimeout(s.timer);
      window.clearTimeout(s.gap);
      s.justRead = false;
    };
  }, [control]);

  return control;
}

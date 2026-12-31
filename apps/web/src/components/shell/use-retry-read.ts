"use client";

import { useEffect, useState } from "react";
import { backoff, classify, limitWait, type SyncError } from "@/lib/local-queue/sync";

/** 刚自动读过之后这么久内的事件合成一次，推迟到满这么久再读：恢复联网和回到前台常常同时发生。 */
export const EVENT_GAP_MS = 1000;

export type RetryRead = {
  /** 这次没读到：安排下一次。 */
  failed: (error: unknown) => void;
  /** 读到了，或用户自己点了“重新读取”：取消安排，下次失败重新数。 */
  done: () => void;
  /** 上一次没读到，正等着再读。 */
  waiting: () => boolean;
};

/** `useRetryRead` 的状态和定时器；放在组件外面，每个外壳建一个，一直用到卸载。 */
function createRetryRead(read: () => void) {
  let waiting = false;
  let failures = 0;
  /** 429 要等到什么时候（毫秒时刻）；0 = 没有在等。 */
  let limitedUntil = 0;
  let justRead = false;
  /** 刚读过的一秒里来过事件：满一秒时再读。 */
  let wakeLater = false;
  let timer: number | undefined;
  let gap: number | undefined;

  const start = () => {
    window.clearTimeout(timer);
    window.clearTimeout(gap);
    limitedUntil = 0;
    justRead = true;
    wakeLater = false;
    gap = window.setTimeout(() => {
      justRead = false;
      if (wakeLater) wake();
    }, EVENT_GAP_MS);
    read();
  };
  const wake = () => {
    if (!waiting || document.visibilityState !== "visible") return;
    if (Date.now() < limitedUntil) return;
    if (justRead) {
      wakeLater = true;
      return;
    }
    failures = 0;
    start();
  };
  return {
    wake,
    failed: (error: unknown) => {
      waiting = true;
      failures += 1;
      const limited = classify(error) === "limited";
      const wait = limited
        ? limitWait((error as SyncError).retryAfter, failures)
        : backoff(failures);
      limitedUntil = limited ? Date.now() + wait : 0;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        limitedUntil = 0;
        if (document.visibilityState === "visible") start();
      }, wait);
    },
    done: () => {
      window.clearTimeout(timer);
      waiting = false;
      wakeLater = false;
      failures = 0;
      limitedUntil = 0;
    },
    waiting: () => waiting,
    /** 卸载：停掉定时器。 */
    stop: () => {
      window.clearTimeout(timer);
      window.clearTimeout(gap);
      justRead = false;
      wakeLater = false;
    },
  };
}

/**
 * 打开时没读到账号和展会，之后自己再读（EA-M1A-01，QA EA-QA-46）。
 *
 * 输入 `read`：开始读一次（不等结果），必须是稳定的函数；调用方读完后调 `failed` 或 `done`。
 * 什么时候读：
 * - 按本机队列的退避表：5 秒、30 秒、2 分钟，之后每 10 分钟；429 按 `Retry-After` 等；
 * - 回到前台、恢复联网（`online` 事件）时立即读，并从 5 秒重新数起；429 还没等满时不读。
 *   刚读过不到一秒时推迟到满一秒再读，不能丢掉：那次可能赶在恢复之前失败了，下一次退避要等 10 分钟。
 * 页面在后台时到点也不读，等回到前台。`done` 之后、第一次 `failed` 之前什么都不做。
 *
 * .NET 类比：像一个手写的 Polly 等待重试策略，外加两个能提前唤醒它的事件；区别是没有后台线程，
 * 只是浏览器的定时器，页面冻结时它也停。
 */
export function useRetryRead(read: () => void): RetryRead {
  const [control] = useState(() => createRetryRead(read));
  useEffect(() => {
    document.addEventListener("visibilitychange", control.wake);
    window.addEventListener("online", control.wake);
    return () => {
      document.removeEventListener("visibilitychange", control.wake);
      window.removeEventListener("online", control.wake);
      control.stop();
    };
  }, [control]);
  return control;
}

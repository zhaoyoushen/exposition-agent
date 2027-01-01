"use client";

import { useEffect, useState } from "react";
import { apiRequest } from "@/lib/api-client";
import { onCountsChanged } from "@/lib/counts-changed";

/** 定时刷新间隔：60 秒。同事的操作、AI 整理完成没有推送，靠它兜底。 */
export const COUNTS_REFRESH_MS = 60_000;

/**
 * 手机上的内容变化引起的读取，两次之间至少隔这么久：第一次马上读，这段时间里再来的合成一次，到点再读。
 * 所以不到 10 秒内传上去的，不管几条，最多读 5 次（第 0、2.5、5、7.5、10 秒）。
 * 不能更长：传上去以后 3 秒内数字要对（QA 的通过标准）。
 */
export const QUEUE_READ_GAP_MS = 2_500;

/** `GET /exhibitions/{id}/summary`：本人、这个展会。`needs_action` 和 `/me/pending` 是服务器同一个函数。 */
export type ExhibitionCounts = {
  recorded_today: number;
  needs_action: number;
  confirmed: number;
};

const readCounts = (exhibitionId: string) =>
  apiRequest(`/exhibitions/${exhibitionId}/summary`) as Promise<ExhibitionCounts>;

/**
 * 首页三个数字和“待处理”角标在服务器上的部分，全应用只在外壳里读这一处（EA-FIX-01）。
 *
 * 什么时候读：
 * - 读到当前展会、切换展会、外壳从手机上的副本换成服务器的数据（`offline` 变回 false）；
 * - 恢复联网、回到前台、窗口重新获得焦点、前台每 `COUNTS_REFRESH_MS`；
 * - `countsChanged` 通知（见 `lib/counts-changed.ts`）。页面在后台时都不读，回到前台会读。
 *
 * 返回 null 表示这个展会的数字还没读到（页面写“—”、不显示角标）。切换展会时在同一次渲染里就变成 null，
 * 上一个展会晚到的结果丢弃；同一个展会重新读取期间、读取失败时都保留原来的数字。
 *
 * 几次读取可以同时在路上：用户刚确认完就读，不等前一次（它可能正等着超时）。每次读取有编号，
 * 比已显示的更早发出的结果晚到时不采用，数字不会倒退。
 *
 * 读取函数不做成参数：带默认值的函数参数在生产构建里会被压缩工具内联成每次渲染都新建的函数，放进 effect
 * 的依赖就成了“读 → 渲染 → 再读”的死循环，而开发服务器和单元测试里都没有这个问题
 * （`tests/prod-idle-reads.spec.ts` 用生产构建检查）。effect 的依赖只放字符串、布尔这样的值。
 */
export function useExhibitionCounts(
  exhibitionId: string | null,
  offline: boolean = false,
): ExhibitionCounts | null {
  const [shown, setShown] = useState<{ id: string | null; counts: ExhibitionCounts | null }>({
    id: exhibitionId,
    counts: null,
  });
  // 渲染时就清掉，不放进 effect：否则切换后的第一帧还是上一个展会的数字；切走再切回来也一样要清。
  if (shown.id !== exhibitionId) setShown({ id: exhibitionId, counts: null });

  useEffect(() => {
    if (!exhibitionId) return;
    let active = true;
    let sent = 0;
    let applied = 0;
    let onWay = 0;
    let gap: number | undefined;
    let changedInGap = false;

    const read = async () => {
      if (document.visibilityState === "hidden") return;
      changedInGap = false; // 现在发出的这一次已经包含之前的变化
      const ticket = ++sent;
      onWay += 1;
      try {
        const counts = await readCounts(exhibitionId);
        if (!active || ticket < applied) return;
        applied = ticket;
        setShown({ id: exhibitionId, counts });
      } catch {
        // 保留原来的数字：闪成 0 或“—”会让人以为内容丢了。
      } finally {
        onWay -= 1;
      }
    };
    const readIfIdle = () => {
      if (onWay === 0) void read();
    };
    const readForQueue = () => {
      if (gap !== undefined) {
        changedInGap = true;
        return;
      }
      gap = window.setTimeout(() => {
        gap = undefined;
        if (changedInGap) readForQueue();
      }, QUEUE_READ_GAP_MS);
      void read();
    };
    const readNow = () => void read();

    readNow();
    const timer = window.setInterval(readIfIdle, COUNTS_REFRESH_MS);
    const unsubscribe = onCountsChanged((change) => {
      if (change === "queue") readForQueue();
      else if (change === "now") readNow();
      else readIfIdle();
    });
    document.addEventListener("visibilitychange", readIfIdle);
    window.addEventListener("focus", readIfIdle);
    window.addEventListener("online", readNow);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.clearTimeout(gap);
      unsubscribe();
      document.removeEventListener("visibilitychange", readIfIdle);
      window.removeEventListener("focus", readIfIdle);
      window.removeEventListener("online", readNow);
    };
  }, [exhibitionId, offline]);

  return shown.id === exhibitionId ? shown.counts : null;
}

"use client";

import { useEffect } from "react";
import { apiRequest } from "@/lib/api-client";
import type { Lead } from "@/lib/lead-fields";
import { StatusChip } from "../ui/status-chip";

/**
 * 客户列表里每位客户的整理汇总标签（states.md §4.2 E，EA-05+06）：整理中 / 整理失败 / 不显示。
 *
 * 单独放一个文件，列表本身只插一行：EA-02b 同时在改列表的行（录入人 · 时间），合并时只需把
 * 这个标签放进他们那一行的右端，并在有状态标签时隐藏“时间已校正”（一行只放一个标签）。
 * 读屏：标签前有看不见的逗号，接在前面的文字后面读。
 */
export function LeadProcessingTag({ state }: { state: Lead["processing_state"] }) {
  if (state !== "processing" && state !== "failed") return null;
  return (
    <>
      <span className="sr-only">，</span>
      <StatusChip tone={state} className="shrink-0">
        {state === "processing" ? "整理中" : "整理失败"}
      </StatusChip>
    </>
  );
}

/**
 * 列表里有“整理中”的行时，每 4 秒重读当前筛选和搜索的第一页（``path`` 不带 offset/limit），
 * 把读到的整页交给 ``update``；没有就停。读不到时静默跳过下一次再读（列表不显示连接提示）。
 *
 * 整理结束时，同一次读取里的行已经带着新的名字、卡片字段和 confirmation_state，“待确认”数量也变了
 * （EA-19 Designer 复核）：调用方用整行替换，不能只改 processing_state。
 */
export function useLeadProcessingPoll(
  path: string,
  items: Lead[],
  update: (page: { items: Lead[]; counts?: { pending: number } | null }) => void,
) {
  const anyProcessing = items.some((item) => item.processing_state === "processing");
  const limit = Math.min(Math.max(items.length, 1), 100);
  useEffect(() => {
    if (!anyProcessing) return;
    // 筛选或搜索词变了之后才回来的旧结果不交给调用方：它会按旧条件删掉新列表里的行。
    let active = true;
    const timer = window.setInterval(() => {
      apiRequest(`${path}${path.includes("?") ? "&" : "?"}limit=${limit}`)
        .then((value) => {
          if (active) update(value as { items: Lead[]; counts?: { pending: number } | null });
        })
        .catch(() => undefined);
    }, 4000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [anyProcessing, path, limit, update]);
}

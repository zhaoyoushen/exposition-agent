"use client";

import { useState, type ReactNode } from "react";
import { ApiError } from "@/lib/api-client";
import {
  READ_FAILURE,
  decidedPanelText,
  type DecidedEntry,
  type PromptDecided,
} from "@/lib/draft-review";
import { failureReason, type QueryFailure } from "@/lib/submission";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";

/**
 * “这条记录已经被拆分了 / 这条提示已经处理过了”（EA-12 v2 打开前必须修好的第 5 条，
 * Designer 2026-12-24）：两人同时处理同一条提示，后到的人看到的阻断面板。
 *
 * 和“这位客户已经被确认了”（23-16）同一种：没有右上“关闭”，Esc 和点遮罩都不关；打开时焦点在标题上。
 * 只有一个主按钮“看最新的资料”（普通主按钮样式），按下后重新读取客户：
 * - 客户还在：调用方关掉面板、显示最新内容（不保留这一页上没保存的修改）；
 * - 客户随拆分删除了（读取 404）：调用方离开页面，带 4 秒提示条；
 * - 读取失败：面板留着、标题正文不变，按钮上方红条写原因，按钮变成“再试一次”。
 *
 * 拆分面板换成这段内容（`useDecidedPanel`），“不是，只有 1 位客户”另开一个同样内容的面板
 * （`PromptDecidedSheet`）。
 */
export type DecidedPanelOptions = {
  decided: PromptDecided | null;
  entry: DecidedEntry;
  /** 页面正显示的提示里的副本条数；服务器给不出（写入选择时清空了客户人数）。 */
  copyCount: number | null;
  timezone: string;
  /** 放弃这一页的修改、重新读取客户并显示最新内容。失败时抛出（ApiError）。 */
  onReload: () => Promise<void>;
  /** 读取 404：客户随拆分删除了，离开页面。 */
  onDeleted: () => void;
};

type Phase = { kind: "idle" } | { kind: "loading" } | { kind: "failed"; reason: QueryFailure };

/** 面板的标题、正文、按钮区和 busy；`decided` 为 null 时不用它的结果。 */
export function useDecidedPanel({
  decided,
  entry,
  copyCount,
  timezone,
  onReload,
  onDeleted,
}: DecidedPanelOptions): {
  title: string;
  description: ReactNode;
  children: ReactNode;
  busy: boolean;
} {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const text = decided ? decidedPanelText(decided, entry, copyCount, timezone) : null;

  async function reload() {
    setPhase({ kind: "loading" });
    try {
      await onReload();
      setPhase({ kind: "idle" });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        onDeleted();
        return;
      }
      setPhase({ kind: "failed", reason: failureReason(error) });
    }
  }

  const loading = phase.kind === "loading";
  return {
    title: text?.title ?? "",
    description: text ? <p className="m-0">{text.body}</p> : null,
    busy: loading,
    children: (
      <div className="grid gap-2">
        {phase.kind === "failed" ? (
          <Banner tone="alert" title={READ_FAILURE[phase.reason]} />
        ) : null}
        {/* block：加载时换成“正在读取…”，宽度不变。 */}
        <Button size="lg" block loading={loading} onClick={() => void reload()}>
          {loading ? "正在读取…" : phase.kind === "failed" ? "再试一次" : "看最新的资料"}
        </Button>
      </div>
    ),
  };
}

/** “不是，只有 1 位客户”被拒绝时另开的同样内容的面板。 */
export function PromptDecidedSheet(options: DecidedPanelOptions) {
  const panel = useDecidedPanel(options);
  return (
    <Sheet
      open={options.decided !== null}
      onClose={() => undefined}
      hideClose
      focusTitle
      busy={panel.busy}
      title={panel.title}
      description={panel.description}
    >
      {panel.children}
    </Sheet>
  );
}

"use client";

import { useEffect, useRef } from "react";
import { cx, focusRing } from "./cx";
import { AlertIcon, InfoIcon } from "./icons";
import { KeepTogether } from "./keep-together";

export type FloatingToastProps = {
  /** 一句话；null 或空串时不显示。 */
  text: string | null;
  /** 右侧一个文字按钮（例如“知道了”“查看团队”）。点它由调用方决定做什么（通常同时把 text 清空）。 */
  action?: { label: string; onClick: () => void };
  /**
   * true：不自动消失，等用户点动作或调用方清掉（例如 EA-08“录音被打断”、/join 的“没有加入 A”）。
   * false（默认）：给了 `onHide` 时 4 秒后调用它；不给就由调用方自己计时（PR #41 的用法）。
   */
  stays?: boolean;
  onHide?: () => void;
  /**
   * fail（EA-19 导出没成功，样稿 12-03）：红底（alert-ink）、感叹号图形、role="alert"。
   * 失败提示要用户处理（通常带“重试”），调用方同时给 `stays`。
   */
  tone?: "ink" | "fail";
};

/** 自动消失的提示条显示多久（tokens.md §6 Toast：成功 4 秒）。 */
export const TOAST_MS = 4000;

/**
 * 浮在视口里的提示条（tokens.md §5、§6 Toast；Designer PR #41 复核第 1 处）：
 * 不占文档流、不把内容往下推，页面滚到哪里都看得见。水平居中，宽度不超过正文宽度；浮层阴影、z-30。
 * 墨色底、白字、信息图标（不用对勾）；role="status"：礼貌地朗读一次。
 *
 * 位置：在底部导航或 ActionBar 上方 12px（外壳把底部栏的高度写在 `--shell-bottom-bar-height`），
 * 没有底部栏时离视口底边 16px 加安全区，不盖住“保存”“加入”这类主按钮。
 *
 * 不自动消失 + 一个动作按钮的变体（EA-20 加，EA-08 复用；Designer 2026-12-23）：动作按钮在右侧，
 * 文字按钮、白字下划线，可点区域不小于 44×44。
 */
export function FloatingToast({
  text,
  action,
  stays = false,
  onHide,
  tone = "ink",
}: FloatingToastProps) {
  // onHide 存在 ref 里：调用方每次渲染传进来的新函数不会重置 4 秒的计时。
  const hide = useRef(onHide);
  useEffect(() => {
    hide.current = onHide;
  }, [onHide]);
  useEffect(() => {
    if (!text || stays) return;
    const timer = window.setTimeout(() => hide.current?.(), TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [text, stays]);

  if (!text) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[max(calc(var(--shell-bottom-bar-height,0px)+12px),calc(env(safe-area-inset-bottom)+16px))] z-30 flex justify-center px-4">
      <div
        role={tone === "fail" ? "alert" : "status"}
        className={cx(
          "m-0 flex w-full max-w-[34rem] items-start gap-2 rounded-md py-3 pl-4 text-meta text-white shadow-overlay",
          tone === "fail" ? "bg-alert-ink" : "bg-ink",
          action ? "pointer-events-auto items-center py-1 pr-1.5" : "pr-4",
        )}
      >
        <span className={cx("shrink-0", action ? "" : "mt-0.5")}>
          {tone === "fail" ? <AlertIcon /> : <InfoIcon />}
        </span>
        <p className={cx("m-0 min-w-0 flex-1 [overflow-wrap:anywhere]", action && "py-2")}>
          <KeepTogether text={text} />
        </p>
        {action ? (
          <button
            type="button"
            onClick={action.onClick}
            className={cx(
              "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-sm bg-transparent px-2.5",
              "font-bold text-white underline underline-offset-2",
              focusRing,
            )}
          >
            {action.label}
          </button>
        ) : null}
      </div>
    </div>
  );
}

"use client";

import type { ReactNode } from "react";
import { cx, focusRing } from "./cx";
import { AlertIcon, InfoIcon } from "./icons";

/**
 * 浮在视口里的提示条（tokens.md §5、§6 Toast；Designer PR #41 复核第 1 处）：
 * 不占文档流、不把内容往下推，页面滚到哪里都看得见。位置在视口底部，离底边 16px 加安全区，
 * 水平居中，宽度不超过正文宽度；浮层阴影、z-30。显示多久由调用方决定（成功 4 秒）。
 * role="status"：礼貌地朗读一次。
 *
 * EA-19 加了三个可选项（样稿 22-05、12-03）：
 * - ``action``：右侧的文字按钮（“知道了”“重试”）；有按钮的提示条不自动消失，由调用方关掉；
 * - ``tone="fail"``：红色（导出没成功），用 role="alert"；
 * - ``aboveNav``：页面有底部导航时，浮在导航上面约 13px（导航 56px + 1px 边线），不盖住导航。
 */
export function FloatingToast({
  text,
  action,
  tone = "ink",
  aboveNav = false,
}: {
  text: ReactNode | null;
  action?: ReactNode;
  tone?: "ink" | "fail";
  aboveNav?: boolean;
}) {
  if (!text) return null;
  return (
    <div
      className={cx(
        "pointer-events-none fixed inset-x-0 z-30 flex justify-center px-4",
        aboveNav
          ? "bottom-[calc(env(safe-area-inset-bottom)+70px)]"
          : "bottom-[calc(env(safe-area-inset-bottom)+16px)]",
      )}
    >
      <div
        role={tone === "fail" ? "alert" : "status"}
        className={cx(
          "m-0 flex w-full max-w-[34rem] items-start gap-2 rounded-md px-4 py-3 text-meta text-white shadow-overlay",
          tone === "fail" ? "bg-alert-ink" : "bg-ink",
          action ? "pointer-events-auto items-center" : null,
        )}
      >
        <span className={cx("shrink-0", action ? null : "mt-0.5")}>
          {tone === "fail" ? <AlertIcon /> : <InfoIcon />}
        </span>
        <span className="min-w-0 flex-1">{text}</span>
        {action ? <span className="-my-1.5 -mr-1 shrink-0">{action}</span> : null}
      </div>
    </div>
  );
}

/** 提示条右侧的文字按钮：白字下划线，可点区域 44×44（E10）。 */
export function ToastAction(props: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cx(
        "min-h-11 min-w-11 cursor-pointer border-0 bg-transparent px-2 text-meta font-bold text-white underline",
        focusRing,
        props.className,
      )}
    />
  );
}

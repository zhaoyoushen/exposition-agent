"use client";

import { InfoIcon } from "./icons";

/**
 * 浮在视口里的提示条（tokens.md §5、§6 Toast；Designer PR #41 复核第 1 处）：
 * 不占文档流、不把内容往下推，页面滚到哪里都看得见。位置在视口底部，离底边 16px 加安全区，
 * 水平居中，宽度不超过正文宽度；浮层阴影、z-30。显示多久由调用方决定（成功 4 秒）。
 * role="status"：礼貌地朗读一次。
 */
export function FloatingToast({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+16px)] z-30 flex justify-center px-4">
      <p
        role="status"
        className="m-0 flex w-full max-w-[34rem] items-start gap-2 rounded-md bg-ink px-4 py-3 text-meta text-white shadow-overlay"
      >
        <span className="mt-0.5 shrink-0">
          <InfoIcon />
        </span>
        {text}
      </p>
    </div>
  );
}

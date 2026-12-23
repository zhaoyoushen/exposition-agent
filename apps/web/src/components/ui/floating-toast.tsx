"use client";

import { cx, focusRing } from "./cx";
import { InfoIcon } from "./icons";

export type FloatingToastAction = { label: string; onClick: () => void };

/**
 * 浮在视口里的提示条（tokens.md §5、§6 Toast；Designer PR #41 复核第 1 处）：
 * 不占文档流、不把内容往下推，页面滚到哪里都看得见。位置在视口底部，离底边 16px 加安全区，
 * 水平居中，宽度不超过正文宽度；浮层阴影、z-30。显示多久由调用方决定（成功 4 秒）。
 * role="status"：礼貌地朗读一次。
 *
 * `action`（持续显示的变体，EA-08 录音被打断的提示，states.md §1）：右侧一个文字按钮（例如“知道了”），
 * 提示条不自动消失，由调用方在点按钮、开始新录音或离开页面时去掉。有按钮时提示条可以点（pointer-events），
 * 没有按钮时和原来一样不挡住下面的内容。`bottomOffset` 让它停在底部导航上方。
 */
export function FloatingToast({
  text,
  action,
  aboveNav = false,
}: {
  text: string | null;
  action?: FloatingToastAction;
  /** 停在底部导航上方（记录首页的提示条和 02-02“已存到手机”同一个位置）。 */
  aboveNav?: boolean;
}) {
  if (!text) return null;
  return (
    <div
      className={cx(
        "pointer-events-none fixed inset-x-0 z-30 flex justify-center px-4",
        aboveNav
          ? "bottom-[calc(env(safe-area-inset-bottom)+5rem)]"
          : "bottom-[calc(env(safe-area-inset-bottom)+16px)]",
      )}
    >
      <div
        role="status"
        className={cx(
          "m-0 flex w-full max-w-[34rem] items-start gap-2 rounded-md bg-ink px-4 py-3 text-meta text-white shadow-overlay",
          action && "pointer-events-auto items-center py-1.5 pr-1.5",
        )}
      >
        <span className="mt-0.5 shrink-0">
          <InfoIcon />
        </span>
        <span className="min-w-0 flex-1">{text}</span>
        {action ? (
          <button
            type="button"
            onClick={action.onClick}
            className={cx(
              "min-h-11 min-w-11 shrink-0 cursor-pointer rounded-md bg-transparent px-3 text-meta font-semibold text-white",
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

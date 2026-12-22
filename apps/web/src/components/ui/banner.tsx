import type { ReactNode } from "react";
import { cx } from "./cx";
import { AlertIcon, InfoIcon } from "./icons";

/**
 * 横幅只用于“需要用户行动”的系统状态（visual-direction §2.4）：
 * - warn：警告黄，例如还有 N 条在手机上没上传；
 * - alert：危险红，例如明天删除、无法上传；
 * - info：信息蓝，例如正在同步。
 */
export type BannerTone = "warn" | "alert" | "info";

// 【待 Designer 确认】底色、左侧色条和文字色。
const toneClass: Record<BannerTone, string> = {
  warn: "border-signal bg-signal-tint text-signal-ink",
  alert: "border-alert bg-alert-tint text-alert-ink",
  info: "border-flow bg-flow-tint text-flow-ink",
};

export type BannerProps = {
  tone: BannerTone;
  /** 一句话说明发生了什么，加粗显示。 */
  title: ReactNode;
  /** 可选的补充说明。 */
  children?: ReactNode;
  /** 右侧的行动按钮，通常是一个 Button(variant="ghost") 或链接。 */
  action?: ReactNode;
  className?: string;
};

/**
 * 横幅：左边加粗色条 + 图形 + 文字，右边放行动按钮。
 *
 * 可访问性：alert 用 role="alert"（插入时立即朗读，打断当前朗读），warn/info 用 role="status"
 * （礼貌地排队朗读）。注意 live region 只朗读“插入后发生的变化”，所以横幅应随状态出现时渲染，
 * 而不是一直挂在页面上再切换显示。
 */
export function Banner({ tone, title, children, action, className }: BannerProps) {
  return (
    <div
      role={tone === "alert" ? "alert" : "status"}
      data-tone={tone}
      className={cx(
        "flex items-start gap-2.5 rounded-md border-l-4 px-3.5 py-3 text-meta",
        toneClass[tone],
        className,
      )}
    >
      <span className="mt-0.5">{tone === "info" ? <InfoIcon /> : <AlertIcon />}</span>
      <div className="min-w-0 flex-1">
        <p className="m-0 font-bold">{title}</p>
        {children ? <div className="mt-0.5">{children}</div> : null}
      </div>
      {action ? <div className="-my-1.5 shrink-0">{action}</div> : null}
    </div>
  );
}

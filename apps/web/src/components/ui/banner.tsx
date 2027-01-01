import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cx, focusRing } from "./cx";
import { AlertIcon, InfoIcon } from "./icons";

/**
 * 横幅只用于“需要用户行动”的系统状态（visual-direction §2.4）：
 * - warn：警告黄，例如还有 N 条在手机上没上传；
 * - alert：危险红，例如明天删除、无法上传；
 * - info：信息蓝，例如正在同步。
 */
export type BannerTone = "warn" | "alert" | "info";

// 外观已由 Designer 确认：浅底 + 4px 左色条 + 对应 *-ink 文字色。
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
  /** 行动按钮，用 <BannerAction>（或同样外观的链接，见 bannerActionClassName）。 */
  action?: ReactNode;
  /**
   * 动作的摆法（tokens.md §6 Banner）：
   * - end（默认）：右侧，只用于正文是一句短话的横幅；
   * - below：正文下面、与正文左对齐，正文较长时用（EA-05+06 的失败横幅，states.md §4.2）。
   *   按钮下外边距 -10px 吃进横幅的下内边距，按钮底离横幅底 2px。
   */
  actionPlacement?: "end" | "below";
  /**
   * 读屏怎么播报；不给时按颜色定（见下）。红色横幅里的字会自己变、不用打断用户时给 status
   * （“N 条内容已到期，正在试着上传”，states.md §1.1）。
   */
  role?: "alert" | "status";
  className?: string;
};

/**
 * 横幅：左边加粗色条 + 图形 + 文字，右边放行动按钮。标题 16px 粗体，说明 14px。
 *
 * 用法限制：同一屏最多一条横幅（评审 P0-2）。多个系统状态同时存在时，只显示最需要处理的那条，
 * 其余放进同步详情等二级入口，防止小屏首屏被横幅占满。
 *
 * 可访问性：alert 用 role="alert"（插入时立即朗读，打断当前朗读），warn/info 用 role="status"
 * （礼貌地排队朗读）。注意 live region 只朗读“插入后发生的变化”，所以横幅应随状态出现时渲染，
 * 而不是一直挂在页面上再切换显示。
 */
export function Banner({
  tone,
  title,
  children,
  action,
  actionPlacement = "end",
  role = tone === "alert" ? "alert" : "status",
  className,
}: BannerProps) {
  const below = action && actionPlacement === "below";
  return (
    <div
      // 动作在正文下面时，live region 只包住标题和正文：按钮文字变化（例如“正在提交…”）
      // 不算区域内的变化，读屏不重读整条横幅（Designer PR #41 复核第 5 处）。
      role={below ? undefined : role}
      data-tone={tone}
      className={cx(
        "flex items-start gap-2.5 rounded-md border-l-4 px-3.5 py-3 text-meta",
        toneClass[tone],
        className,
      )}
    >
      <span className="mt-1">{tone === "info" ? <InfoIcon /> : <AlertIcon />}</span>
      <div className="min-w-0 flex-1">
        <div role={below ? role : undefined}>
          <p className="m-0 text-body font-bold">{title}</p>
          {children ? <div className="mt-0.5">{children}</div> : null}
        </div>
        {below ? <div className="-mb-2.5 -ml-1.5">{action}</div> : null}
      </div>
      {action && actionPlacement === "end" ? (
        <div className="-my-3 -mr-1.5 shrink-0">{action}</div>
      ) : null}
    </div>
  );
}

/**
 * 横幅动作的外观：继承横幅文字色、加粗、下划线，看得出是可点的；高 48px 满足触控目标。
 * 导出给链接复用（例如 <Link className={bannerActionClassName}>）。
 */
export const bannerActionClassName = cx(
  "inline-flex min-h-12 cursor-pointer items-center rounded-sm bg-transparent px-1.5",
  "text-current font-bold underline underline-offset-2",
  focusRing,
);

/**
 * 正文下面的动作（actionPlacement="below"）：可点区域高 44px（tokens.md §6），
 * 加载中（aria-busy）不画下划线、旋转圈在文字左边。
 */
export const bannerActionBelowClassName = cx(
  "inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-sm bg-transparent px-1.5",
  "text-current font-bold underline underline-offset-2 aria-busy:no-underline",
  focusRing,
);

/** 横幅里的行动按钮（例如“立即同步”）。默认 type="button"。 */
export function BannerAction({
  className,
  type = "button",
  placement = "end",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { placement?: "end" | "below" }) {
  const base = placement === "below" ? bannerActionBelowClassName : bannerActionClassName;
  return <button type={type} className={cx(base, className)} {...rest} />;
}

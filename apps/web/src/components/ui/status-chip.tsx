import type { ReactNode } from "react";
import { cx } from "./cx";
import { AlertIcon, CheckIcon, DotIcon, RingIcon, SpinnerIcon } from "./icons";

/**
 * 状态标签的六种“语气”，对应 docs/ux/ia-and-flows.md §4 统一状态表：
 * - local：在手机上 / 等待网络（信号黄 + 实心点）；
 * - processing：上传中 · 转写中 · 识别中 · 整理中（流程蓝 + 旋转圈）；
 * - review：待核对文字 / 待确认（白底黄框 + 空心圈）；
 * - confirmed：已确认（展位绿 + 对勾）；
 * - failed：转写失败 · 整理失败 · 明天删除 · 无法上传（警示红 + 感叹号）；
 * - note：时间已校正等只提示、不需要操作的灰色标签（无图形）；
 * - due：第 5 天起写删除时间、“已到期，等待上传”（黄底、signal-ink 字、不带实心点，states.md §1.1）。
 *
 * 后端状态到这组语气和用词的映射不在这里做，留给 lib/record-status.ts（visual-direction §4.5），
 * 这样组件只关心“怎么显示”，文案集中在一处。
 */
export type StatusTone =
  "local" | "processing" | "review" | "confirmed" | "failed" | "note" | "due";

// 外观已由 Designer 确认。文字色一律用对应的 *-ink 令牌保证对比度。
// 所有语气都有 1.5px 边框（多数透明），这样带黄框的“待确认”和其他标签在同一行里一样高。
const toneClass: Record<StatusTone, string> = {
  local: "border-transparent bg-signal-tint text-signal-ink",
  processing: "border-transparent bg-flow-tint text-flow-ink",
  review: "border-signal bg-surface text-signal-ink",
  confirmed: "border-transparent bg-booth-tint text-booth-deep",
  failed: "border-transparent bg-alert-tint text-alert-ink",
  note: "border-transparent bg-neutral-tint text-ink-2",
  due: "border-transparent bg-signal-tint text-signal-ink",
};

const toneIcon: Record<StatusTone, ReactNode> = {
  local: <DotIcon />,
  processing: <SpinnerIcon />,
  review: <RingIcon />,
  confirmed: <CheckIcon />,
  failed: <AlertIcon />,
  note: null,
  due: null,
};

export type StatusChipProps = {
  tone: StatusTone;
  /** 用户看到的状态文字，必须有：颜色和图形只是辅助。 */
  children: ReactNode;
  /** 画转圈，代替这种语气平时的图形（红色的“已到期，正在上传”）。颜色和文字不变。 */
  spinner?: boolean;
  className?: string;
  /** 悬停说明（例如“时间已校正”的原因）；读屏仍读标签文字，不另加 aria-label。 */
  title?: string;
};

/**
 * 状态标签：颜色 + 图形 + 文字三者同时出现，不只靠颜色表达状态。
 *
 * 纯展示组件，没有交互，也不带 live region：状态变化需要朗读时，由页面在外层放 role="status"。
 * 13px 是方案允许的最小字号，只用于标签。
 */
export function StatusChip({ tone, children, spinner = false, className, title }: StatusChipProps) {
  return (
    <span
      data-tone={tone}
      title={title}
      className={cx(
        "inline-flex h-6 items-center gap-1.5 rounded-full border-[1.5px] px-2.5 text-label font-semibold whitespace-nowrap",
        toneClass[tone],
        className,
      )}
    >
      {spinner ? <SpinnerIcon /> : toneIcon[tone]}
      <span>{children}</span>
    </span>
  );
}

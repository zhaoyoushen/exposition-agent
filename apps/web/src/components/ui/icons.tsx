/*
 * 状态图形。设计规则：状态必须同时有颜色、图形和文字，图形保证色弱用户和强光下也能区分。
 * 图形只是辅助，一律 aria-hidden，含义由旁边的文字承担。颜色取 currentColor，跟随所在组件。
 * 形状和尺寸已由 Designer 确认。
 */

/** 实心点：在手机上 / 待上传。 */
export function DotIcon() {
  return <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-current" />;
}

/** 空心圈：待核对、待确认（白底黄框的那组状态）。 */
export function RingIcon() {
  return (
    <span aria-hidden="true" className="size-2 shrink-0 rounded-full border-2 border-current" />
  );
}

/**
 * 旋转圈：处理中。只在用户没有开启“减少动态效果”时转动。
 * size：sm 10px 用在状态标签里，xs12 12px 用在横幅里的加载动作（样稿 19-05），md 16px 用在加载中的按钮里。
 */
export function SpinnerIcon({ size = "sm" }: { size?: "sm" | "xs12" | "md" }) {
  return (
    <span
      aria-hidden="true"
      data-spinner=""
      className={
        (size === "md" ? "size-4 " : size === "xs12" ? "size-3 " : "size-2.5 ") +
        "shrink-0 rounded-full border-2 border-current border-r-transparent motion-safe:animate-spin"
      }
    />
  );
}

/** 对勾：已确认 / 成功。 */
export function CheckIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3 shrink-0" fill="none">
      <path
        d="M3 8.5l3 3 7-7"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** 感叹号：失败、即将删除、需要处理的警告。 */
export function AlertIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0" fill="none">
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 4.5v4.2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="8" cy="11.3" r="1" fill="currentColor" />
    </svg>
  );
}

/** 信息：i。 */
export function InfoIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" className="size-3.5 shrink-0" fill="none">
      <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 7.2v4.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="8" cy="4.8" r="1" fill="currentColor" />
    </svg>
  );
}

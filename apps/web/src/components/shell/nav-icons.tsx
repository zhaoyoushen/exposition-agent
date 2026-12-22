/*
 * 底部导航的四个图标（样稿 01：线性图标，24px，描边 1.8）。图标只是辅助，aria-hidden，
 * 含义由下方的文字承担；颜色取 currentColor，跟随选中/未选中的文字色。
 */

const common = {
  "aria-hidden": true,
  viewBox: "0 0 24 24",
  className: "size-6 shrink-0",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

/** 记录：麦克风。 */
export function MicIcon() {
  return (
    <svg {...common}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" />
    </svg>
  );
}

/** 待处理：收件盘。 */
export function InboxIcon() {
  return (
    <svg {...common}>
      <path d="M4 13l2.2-7.2A1.5 1.5 0 0 1 7.6 4.7h8.8a1.5 1.5 0 0 1 1.4 1.1L20 13" />
      <path d="M4 13v5a1.5 1.5 0 0 0 1.5 1.5h13A1.5 1.5 0 0 0 20 18v-5h-4.5l-1.2 2h-4.6l-1.2-2z" />
    </svg>
  );
}

/** 客户：两个人。 */
export function PeopleIcon() {
  return (
    <svg {...common}>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 19.5a5.5 5.5 0 0 1 11 0" />
      <path d="M15.5 4.9a3.2 3.2 0 0 1 0 6.2M17.5 14.3a5.5 5.5 0 0 1 3 5.2" />
    </svg>
  );
}

/** 我的：单人。 */
export function PersonIcon() {
  return (
    <svg {...common}>
      <circle cx="12" cy="8" r="3.6" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </svg>
  );
}

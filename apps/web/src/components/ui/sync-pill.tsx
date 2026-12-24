import { cx, focusRing } from "./cx";
import { AlertIcon, CheckIcon, DotIcon, SpinnerIcon } from "./icons";

/**
 * 同步状态（visual-direction §2.4，ia-and-flows §1 第 3 条）。这是 EA-16 固定下来的接口，
 * EA-08 的手机本地队列只需要产出这个值，外壳和胶囊不用再改：
 *
 * - synced：已全部上传（绿 + 对勾）；
 * - uploading：正在上传 N 条（蓝 + 旋转圈）；
 * - pending：N 条未上传，等待网络或下次同步（黄 + 实心点）；
 * - offline：离线（灰 + 实心点）；
 * - failed：N 条无法上传（红 + 感叹号），优先级最高。
 *
 * EA-08 上线前没有本地队列，外壳固定传 `{ kind: "synced" }`。
 */
export type SyncStatus =
  | { kind: "synced" }
  | { kind: "uploading"; count: number }
  | { kind: "pending"; count: number }
  | { kind: "offline" }
  | { kind: "failed"; count: number };

// 颜色沿用 StatusChip 的语气（tokens.md §6：SyncPill 是 StatusChip 的大号版），文字一律用 *-ink 保证对比度。
const look: Record<SyncStatus["kind"], string> = {
  synced: "bg-booth-tint text-booth-deep",
  uploading: "bg-flow-tint text-flow-ink",
  pending: "bg-signal-tint text-signal-ink",
  offline: "bg-neutral-tint text-ink-2",
  failed: "bg-alert-tint text-alert-ink",
};

/** 胶囊上的文字。和读屏名称共用，保证“看到的”和“听到的”一致。 */
export function syncLabel(status: SyncStatus): string {
  switch (status.kind) {
    case "synced":
      return "已全部上传";
    case "uploading":
      return `正在上传 ${status.count} 条`;
    case "pending":
      return `${status.count} 条未上传`;
    case "offline":
      return "离线";
    case "failed":
      return `${status.count} 条无法上传`;
  }
}

function SyncIcon({ status }: { status: SyncStatus }) {
  switch (status.kind) {
    case "synced":
      return <CheckIcon />;
    case "uploading":
      return <SpinnerIcon />;
    case "failed":
      return <AlertIcon />;
    default:
      return <DotIcon />;
  }
}

export type SyncPillProps = {
  status: SyncStatus;
  /**
   * 点按打开“手机上的内容”面板（EA-08）。不传时胶囊只是状态显示，不渲染成按钮——
   * 没有面板可打开时做成按钮，会让用户点了没反应。
   */
  onOpen?: () => void;
  className?: string;
};

/**
 * 顶部条右侧的同步胶囊：高 44px（tokens.md §6），颜色 + 图形 + 文字同时出现。
 * 状态文字放在 role="status" 里，数量变化时读屏软件会礼貌地播报。
 */
export function SyncPill({ status, onOpen, className }: SyncPillProps) {
  const classes = cx(
    "inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-meta font-semibold whitespace-nowrap",
    look[status.kind],
    className,
  );
  const content = (
    <>
      <SyncIcon status={status} />
      <span role="status">{syncLabel(status)}</span>
    </>
  );
  if (!onOpen)
    return (
      <span data-sync={status.kind} className={classes}>
        {content}
      </span>
    );
  return (
    <button
      type="button"
      data-sync={status.kind}
      // 状态文字在 role="status" 里，按钮本身拿不到名称：显式给出，读屏读“3 条未上传，查看手机上的内容”。
      aria-label={`${syncLabel(status)}，查看手机上的内容`}
      aria-haspopup="dialog"
      onClick={onOpen}
      className={cx(classes, "cursor-pointer", focusRing)}
    >
      {content}
    </button>
  );
}

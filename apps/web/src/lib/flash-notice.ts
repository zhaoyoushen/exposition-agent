/**
 * 跨页面的一次性提示条（例如 /join 点“不加入”后回到首页显示 15-09）。
 *
 * 只放在内存里：应用内导航时模块变量还在，下一页取出后立即清掉；刷新后就没有了，
 * 提示条本来就是一次性信息，丢了不影响数据。不放进 sessionStorage，避免刷新后重复出现。
 *
 * 两种（states.md §3、§3.1）：
 * - 默认 4 秒消失；可带一个链接（确认客户资料成功后的“查看”）；
 * - ``sticky``：不自动消失，右侧“知道了”（拆分成功后的提示，和 20-04 同一种）。
 */
export type FlashNotice = {
  /** 以后要用 `clearFlashNotice` 单独清掉它时才给。 */
  key?: string;
  text: string;
  sticky?: boolean;
  action?: { href: string; label: string };
};

let pending: FlashNotice | null = null;
const listeners = new Set<() => void>();

/** 留给下一页：设完就要换页面时用。这一页上正显示着的 `FlashNotice` 不会拿走它。 */
export function setFlashNotice(notice: string | FlashNotice): void {
  pending = typeof notice === "string" ? { text: notice } : notice;
}

/** 不换页面时用：这一页有 `FlashNotice` 就马上显示，没有就留到下一个有的页面。 */
export function showFlashNotice(notice: string | FlashNotice): void {
  setFlashNotice(notice);
  for (const listener of [...listeners]) listener();
}

/** `showFlashNotice` 时通知已经在屏幕上的提示条。 */
export function onFlashNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const clearers = new Set<(key: string) => void>();

/** 只清掉这个 `key` 的提示条，不管还没显示还是正显示着；别的提示条不受影响。 */
export function clearFlashNotice(key: string): void {
  if (pending?.key === key) pending = null;
  for (const clear of [...clearers]) clear(key);
}

/** `clearFlashNotice` 时通知已经在屏幕上的提示条。 */
export function onClearFlashNotice(clear: (key: string) => void): () => void {
  clearers.add(clear);
  return () => void clearers.delete(clear);
}

/** 取出并清掉；没有时返回 null。 */
export function takeFlashNotice(): FlashNotice | null {
  const notice = pending;
  pending = null;
  return notice;
}

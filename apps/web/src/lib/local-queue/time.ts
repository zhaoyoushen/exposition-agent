/**
 * 本机内容的时间规则（技术提案 §3.2、§5.4；states.md §1.1 和通用规则“删除时间的说法”）。
 *
 * 都是绝对时刻（毫秒）：首次保存 + 7×24 小时到期，+ 30×24 小时是硬上限。改手机时区不会改变
 * 到期的时刻，只改变显示的钟点（ea08d 验收 15）。不依赖后台计时器：回到前台立即检查，前台时每分钟检查。
 */
import type { LocalItem } from "./types";

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;
/** 正常到期：首次保存起 7×24 小时。 */
export const EXPIRE_MS = 7 * DAY_MS;
/** 硬上限（owner 2026-12-22）：首次保存起 30×24 小时，不管网络和登录状态一律删除。 */
export const HARD_LIMIT_MS = 30 * DAY_MS;
/** 第 5 天起每天提醒一次：存满 96 小时。 */
export const REMINDER_FROM_MS = 4 * DAY_MS;
/** 删除前 24 小时的警告。 */
export const WARNING_MS = DAY_MS;
/** 前台时多久检查一次到期（同时刷新“今天 / 明天”和 24 小时警告）。 */
export const EXPIRY_CHECK_MS = 60 * 1000;
/** 已删除清单的上限（PO 2026-12-22）：最多 200 条或 90 天，先到为准。 */
export const DELETED_MAX_ENTRIES = 200;
export const DELETED_MAX_AGE_MS = 90 * DAY_MS;
/** 在后台至少这么久再回到前台，算一次新的“打开”（架构师 Q12）。 */
export const NEW_OPEN_AFTER_HIDDEN_MS = 10 * 60 * 1000;

export function savedMs(item: Pick<LocalItem, "firstSavedAt">): number {
  return Date.parse(item.firstSavedAt);
}

export function deleteAt(item: Pick<LocalItem, "firstSavedAt">): number {
  return savedMs(item) + EXPIRE_MS;
}

export function hardLimitAt(item: Pick<LocalItem, "firstSavedAt">): number {
  return savedMs(item) + HARD_LIMIT_MS;
}

/** 这条内容是不是“无法上传”（被移除成员的，或被服务器明确拒绝的）。 */
export function isUnuploadable(item: Pick<LocalItem, "blocked" | "state">): boolean {
  return item.blocked !== null || item.state === "rejected";
}

/**
 * 界面上写的删除时间：已过 7 天、还在手机上的（“已到期，等待上传”）指 30 天硬上限的时间；
 * 其余指 7 天到期的时间。
 */
export function shownDeleteAt(item: LocalItem, now: number): number {
  const due = deleteAt(item);
  if (!isUnuploadable(item) && (item.expiry === "waiting" || now >= due)) return hardLimitAt(item);
  return due;
}

export type Stage = "fresh" | "reminder" | "warning" | "expired";

/**
 * 这条内容现在处在哪个阶段（states.md §1.1 时间线）。“无法上传”的没有提醒和警告阶段。
 * 已到期等待上传的内容在 30 天前最后 24 小时也进入 warning（标题沿用，正文换成“快 30 天”）。
 */
export function stageOf(item: LocalItem, now: number): Stage {
  if (isUnuploadable(item)) return now >= deleteAt(item) ? "expired" : "fresh";
  const due = deleteAt(item);
  if (now >= due) return now >= hardLimitAt(item) - WARNING_MS ? "warning" : "expired";
  if (now >= due - WARNING_MS) return "warning";
  if (now - savedMs(item) >= REMINDER_FROM_MS) return "reminder";
  return "fresh";
}

function parts(at: number, timeZone?: string): Record<string, string> {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  let list: Intl.DateTimeFormatPart[];
  try {
    list = new Intl.DateTimeFormat("en-US", { ...options, timeZone }).formatToParts(at);
  } catch {
    list = new Intl.DateTimeFormat("en-US", options).formatToParts(at);
  }
  return Object.fromEntries(list.map((part) => [part.type, part.value]));
}

/** 手机时区（Intl 给的 IANA 名）。测试可以显式传。 */
export function phoneTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** 同一时刻在两个时区的钟点不同（加“（手机时间）”的条件）。 */
export function differentClock(at: number, phoneZone: string, exhibitionZone: string): boolean {
  const a = parts(at, phoneZone);
  const b = parts(at, exhibitionZone);
  return a.hour !== b.hour || a.minute !== b.minute || a.day !== b.day;
}

function calendarDay(at: number, timeZone: string): string {
  const p = parts(at, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * “今天 16:20 删除”“明天 09:10 删除”“3月14日 16:20 删除”“2027年1月2日 09:10 删除”，
 * 手机时区和展会时区钟点不同时后面加“（手机时间）”。按手机时间显示（PO 2026-12-22）。
 *
 * 不到 24 小时只可能是今天或明天，按手机的日历日写；24 小时及以上写日期，跨年才带年份。
 */
export function deleteTimeLabel(
  at: number,
  now: number,
  exhibitionZone: string,
  phoneZone: string = phoneTimeZone(),
): string {
  const p = parts(at, phoneZone);
  const time = `${p.hour}:${p.minute}`;
  let day: string;
  if (at - now < DAY_MS && at >= now) {
    day = calendarDay(at, phoneZone) === calendarDay(now, phoneZone) ? "今天" : "明天";
  } else {
    const year = parts(now, phoneZone).year === p.year ? "" : `${p.year}年`;
    day = `${year}${p.month}月${p.day}日`;
  }
  const suffix = differentClock(at, phoneZone, exhibitionZone) ? "（手机时间）" : "";
  return `${day} ${time} 删除${suffix}`;
}

/** 已经发生的删除一律写日期：“3月12日 10:24 删除”（不写“今天”）。 */
export function deletedAtLabel(at: number, phoneZone: string = phoneTimeZone()): string {
  const p = parts(at, phoneZone);
  return `${p.month}月${p.day}日 ${p.hour}:${p.minute}`;
}

/** 首次保存时间（记录时间）：当天写“今天 10:21”，否则“03-05 16:20”；按展会时区显示。 */
export function savedTimeLabel(iso: string, now: number, exhibitionZone: string): string {
  const at = Date.parse(iso);
  const p = parts(at, exhibitionZone);
  const time = `${p.hour}:${p.minute}`;
  if (calendarDay(at, exhibitionZone) === calendarDay(now, exhibitionZone)) return `今天 ${time}`;
  return `${p.month.padStart(2, "0")}-${p.day.padStart(2, "0")} ${time}`;
}

/** 录音时长：不满 1 分钟写“42 秒”，否则“1 分 12 秒”（Designer 界面 1）。 */
export function durationLabel(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
}

/** 手机日历日（按手机时区），用于“第 5 天起的提醒每天一次”的标记。 */
export function phoneDay(now: number, phoneZone: string = phoneTimeZone()): string {
  return calendarDay(now, phoneZone);
}

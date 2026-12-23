/**
 * 本机内容在界面上怎么写（states.md §1.1“删除时间写在哪里”、§8、Designer Q6/Q7；ia-and-flows §4）。
 * 纯函数：输入内容和当前时间，输出标签语气和文字，页面只负责摆放。
 */
import {
  deleteAt,
  deleteTimeLabel,
  hardLimitAt,
  isUnuploadable,
  phoneTimeZone,
  savedTimeLabel,
  shownDeleteAt,
  stageOf,
} from "./time";
import type { CaptureKind, LocalItem } from "./types";

/** “无法上传”只有这一个常量（PO 2026-12-23：被明确拒绝的和被移除成员的用同一个红色标签）。 */
export const UNUPLOADABLE_LABEL = "无法上传";

export const KIND_LABEL: Record<CaptureKind, string> = {
  voice: "录音",
  text: "文字",
  card: "名片",
};

/** 标签语气：local 在手机上（黄+点）、processing 上传中（蓝+转圈）、due 黄色删除时间、fail 红。 */
export type ChipTone = "local" | "processing" | "due" | "fail";

export type ItemChip = { tone: ChipTone; text: string; spinner?: boolean };

/** 行标题：客户名称（只有“补充一条”有）或“未命名客户”，加类型。 */
export function itemTitle(item: LocalItem): string {
  const name = item.target.kind === "lead" ? item.target.leadName?.trim() : null;
  return `${name || "未命名客户"} · ${KIND_LABEL[item.captureKind]}`;
}

export type RowContext = { now: number; online: boolean; inFlight: string | null };

function uploadState(item: LocalItem, context: RowContext): string {
  if (item.state === "transcribe_failed")
    return item.transcribeFailure === "no_speech" ? "没认出文字" : "转写失败";
  if (context.inFlight === item.id) return "上传中";
  if (item.attempts > 0) return `上传失败 ${item.attempts} 次`;
  return "等待网络";
}

/**
 * 同步面板一行的标签和小字（states.md §1.1 表格；样稿 05-02、17-05、20-01）。
 * 每一行都写一次删除时间：标签写了的，小字就写上传状态。
 */
export function syncRow(
  item: LocalItem,
  context: RowContext,
  phoneZone: string = phoneTimeZone(),
): { chip: ItemChip; detail: string } {
  const zone = item.exhibitionTimeZone;
  const saved = `首次保存 ${savedTimeLabel(item.firstSavedAt, context.now, zone)}`;
  const due = (at: number) => deleteTimeLabel(at, context.now, zone, phoneZone);
  if (isUnuploadable(item)) {
    return {
      chip: { tone: "fail", text: UNUPLOADABLE_LABEL },
      detail: `${saved} · ${due(deleteAt(item))}`,
    };
  }
  const stage = stageOf(item, context.now);
  if (context.now >= deleteAt(item)) {
    if (context.inFlight === item.id)
      return { chip: { tone: "fail", text: "已到期，正在上传", spinner: true }, detail: saved };
    const latest = `最晚 ${due(hardLimitAt(item))}`;
    if (stage === "warning")
      return {
        chip: { tone: "fail", text: due(hardLimitAt(item)) },
        detail: `${saved} · ${uploadState(item, context)}`,
      };
    return { chip: { tone: "due", text: "已到期，等待上传" }, detail: `${saved} · ${latest}` };
  }
  if (stage === "warning")
    return {
      chip: { tone: "fail", text: due(deleteAt(item)) },
      detail: `${saved} · ${uploadState(item, context)}`,
    };
  if (stage === "reminder")
    return {
      chip: { tone: "due", text: due(deleteAt(item)) },
      detail: `${saved} · ${uploadState(item, context)}`,
    };
  const state = uploadState(item, context);
  const tone: ChipTone =
    state === "上传中" ? "processing" : item.state === "transcribe_failed" ? "fail" : "local";
  return {
    chip: {
      tone,
      text: state === "等待网络" && context.online ? "在手机上" : state,
      spinner: state === "上传中",
    },
    detail: `${saved} · ${due(deleteAt(item))}`,
  };
}

/** 记录首页列表和待处理里的小标签（states.md §1.1 第一列）。 */
export function listChip(
  item: LocalItem,
  context: RowContext,
  phoneZone = phoneTimeZone(),
): ItemChip {
  if (isUnuploadable(item)) return { tone: "fail", text: UNUPLOADABLE_LABEL };
  return syncRow(item, context, phoneZone).chip;
}

/** 首页列表的小字：时间 · 类型 · 时长。 */
export function itemMeta(item: LocalItem, now: number): string {
  const parts = [
    savedTimeLabel(item.firstSavedAt, now, item.exhibitionTimeZone),
    KIND_LABEL[item.captureKind],
  ];
  if (item.durationMs) {
    const total = Math.round(item.durationMs / 1000);
    parts.push(`${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`);
  }
  return parts.join(" · ");
}

/** 删除时间（按 shownDeleteAt），给横幅用：最早一条。 */
export function earliestDelete(items: LocalItem[], now: number): number | null {
  const times = items.map((item) => shownDeleteAt(item, now));
  return times.length ? Math.min(...times) : null;
}

/** 同步面板的排序：按删除时间从早到晚（最后 24 小时的自然在最前）。 */
export function byDeleteTime(items: LocalItem[], now: number): LocalItem[] {
  return [...items].sort((a, b) => shownDeleteAt(a, now) - shownDeleteAt(b, now));
}

/** 被明确拒绝的原因句（Designer Q6）。 */
export function rejectReasonText(item: LocalItem): string {
  if (item.rejectReason === "exhibition_deleted") return "这个展会已经被删除。";
  if (item.rejectReason === "lead_deleted") return "这位客户已经被删除。";
  return item.lastFailure?.message?.trim() || "服务器没有接受这条内容。";
}

/** 日期和时间不拆开折行（states.md 通用规则“删除时间的说法”：“3月14日 16:20”不拆行）。 */
export function keepTogether(text: string): string {
  return text.replace(/(日|今天|明天|\d{2}-\d{2}) (\d{2}:\d{2})/g, "$1\u00a0$2");
}

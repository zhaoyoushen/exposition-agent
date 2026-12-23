/**
 * 客户详情的标题（backlog EA-16）：取草稿或已确认资料里的姓名和公司；都没有时显示“未命名客户”加时间。
 *
 * 为什么先取草稿：AI 整理出姓名后、用户确认前，草稿里的名字比“未命名”更能帮用户认出是哪位客户；
 * 草稿字段是空（null 或空白）时再看已确认资料。
 */
import type { LeadFields } from "./lead-fields";

type TitleSource = Pick<LeadFields, "contact_name" | "company"> | null | undefined;

function pick(value: string | null | undefined): string | null {
  const text = value?.trim();
  return text ? text : null;
}

/** 把时间格式化成“03-12 10:14”，按给定时区显示；时区无效时用手机本地时区。 */
export function formatShortTime(iso: string, timezone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const options: Intl.DateTimeFormatOptions = {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-GB", { ...options, timeZone: timezone }).formatToParts(
      date,
    );
  } catch {
    parts = new Intl.DateTimeFormat("en-GB", options).formatToParts(date);
  }
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("month")}-${get("day")} ${get("hour")}:${get("minute")}`;
}

/**
 * 返回标题文字。
 *
 * @param draft 草稿的候选字段（没有草稿时传 null）
 * @param confirmed 已确认资料（没有时传 null）
 * @param recordedAt 第一条记录的时间（ISO 字符串），用于“未命名客户 · 03-12 10:14”
 * @param timezone 展会时区；记录时间按展会当地时间显示
 */
export function leadTitle(
  draft: TitleSource,
  confirmed: TitleSource,
  recordedAt?: string | null,
  timezone?: string,
): string {
  const name = pick(draft?.contact_name) ?? pick(confirmed?.contact_name);
  const company = pick(draft?.company) ?? pick(confirmed?.company);
  const label = [name, company].filter(Boolean).join(" · ");
  if (label) return label;
  const time = recordedAt ? formatShortTime(recordedAt, timezone) : "";
  return time ? `未命名客户 · ${time}` : "未命名客户";
}

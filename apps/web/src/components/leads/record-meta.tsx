import type { ReactNode } from "react";
import { timezoneLabel } from "@/lib/exhibition-context";
import { formatShortTime } from "@/lib/lead-title";
import { StatusChip } from "../ui/status-chip";

/**
 * EA-02b 的录入人、记录时间和“时间已校正”（docs/ux/states.md §4.1，样稿 18）。
 *
 * 时间一律按展会时区显示（Q7），写法 MM-DD HH:mm；“时间已校正”只在应用里出现，Excel 不标（Q13）。
 * 这些只是显示：权限看服务端的 can_* 字段，不从录入人推断。
 */

export const CORRECTED_TITLE = "手机时间不准，这条记录改用了上传时的时间。";

/** “时间已校正”：中性灰标签；title 给悬停说明，读屏读可见文字（不加 aria-label）。 */
export function CorrectedTag({ className }: { className?: string }) {
  return (
    <StatusChip tone="note" title={CORRECTED_TITLE} className={className}>
      时间已校正
    </StatusChip>
  );
}

/**
 * 客户列表每位客户下面那一行：`王小雨 · 03-12 10:14`，被校正时跟标签。
 * 名字太长只省略名字；时间和标签完整显示。没有记录时只写录入人。
 * 读屏前缀：“录入人 王小雨，记录时间 03-12 10:14”，中间的“·”对读屏隐藏。
 *
 * ``status``：EA-05+06 的整理状态标签（整理中 / 整理失败），放在这一行右端。一行只放一个标签：
 * 有状态标签时不显示“时间已校正”（详情页照常显示，states.md §4.2 E）。
 */
export function RecorderLine({
  name,
  capturedAt,
  corrected,
  timezone,
  status,
}: {
  name: string;
  capturedAt: string | null | undefined;
  corrected: boolean | undefined;
  timezone: string | undefined;
  status?: ReactNode;
}) {
  const time = capturedAt ? formatShortTime(capturedAt, timezone) : "";
  return (
    <div
      className="flex min-w-0 items-center gap-2 text-meta text-muted"
      data-testid="recorder-line"
    >
      <span className="flex min-w-0 whitespace-nowrap">
        <span className="min-w-0 overflow-hidden text-ellipsis" title={name}>
          <span className="sr-only">录入人 </span>
          {name}
        </span>
        {time && (
          <span className="shrink-0">
            {/* 弹性子项开头的普通空格会被吞掉，用不换行空格。 */}
            <span aria-hidden="true">{"\u00a0· "}</span>
            <span className="sr-only">，记录时间 </span>
            <span className="tabular-nums">{time}</span>
          </span>
        )}
      </span>
      {time && corrected && !status && (
        <>
          <span className="sr-only">，</span>
          <CorrectedTag className="shrink-0" />
        </>
      )}
      {status ? <span className="ml-auto flex shrink-0">{status}</span> : null}
    </div>
  );
}

/**
 * 时区名是一个整体（states.md §4.1）：中文通称整段不拆；退回 IANA 名时每段不拆、只在“/”后可折行。
 */
function zoneText(label: string) {
  if (!label.includes("/")) return <span className="whitespace-nowrap">{label}</span>;
  return label.split("/").map((part, index, all) => (
    <span key={index}>
      <span className="whitespace-nowrap">
        {part}
        {index < all.length - 1 ? "/" : ""}
      </span>
      {index < all.length - 1 && <wbr />}
    </span>
  ));
}

/**
 * 客户详情每条记录的标题行：`第 N 条 · 王小雨 · 03-12 10:14 中欧时间`，被校正时跟标签。
 * 折行规则：“日期 时间”不拆；时区名作为一个整体换行（IANA 名可在“/”后断开）；标签整体换行；
 * 很长的名字可以在任意位置折行。
 */
export function RecordTitleLine({
  sequence,
  name,
  capturedAt,
  corrected,
  timezone,
}: {
  sequence: number;
  name: string | undefined;
  capturedAt: string;
  corrected: boolean | undefined;
  timezone: string | undefined;
}) {
  const time = formatShortTime(capturedAt, timezone);
  const zone = timezone ? timezoneLabel(timezone, new Date(capturedAt)) : "";
  return (
    <p className="mt-5 mb-0 text-meta text-muted" data-testid="record-title-line">
      第 {sequence} 条{name ? " · " : ""}
      {name && <span className="break-all">{name}</span>} ·{" "}
      <span className="whitespace-nowrap tabular-nums">{time}</span>
      {zone && (
        <>
          {" "}
          <span className="inline-block max-w-full">{zoneText(zone)}</span>
        </>
      )}
      {corrected && (
        <>
          {" "}
          <CorrectedTag />
        </>
      )}
    </p>
  );
}

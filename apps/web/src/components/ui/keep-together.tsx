import { Fragment } from "react";

/**
 * 日期、时间、时长不在中间折行（states.md 通用规则；Designer PR #49 复核：“3月19 / 日 10:18”
 * “1 分 12 / 秒”）。中文在任意两个字之间都能折行，只把空格换成不换行空格不够，所以把这些片段
 * 包进 `white-space: nowrap` 的 span；文字本身不变（读屏和测试按原文匹配）。
 */
const TOKEN =
  /(?:\d{4}年)?\d{1,2}月\d{1,2}日(?: \d{1,2}:\d{2})?|(?:今天|明天|昨天) \d{1,2}:\d{2}|\d{2}-\d{2} \d{1,2}:\d{2}|\d+ 分 \d+ 秒|\d+ (?:秒|分钟|小时|天)|\d{1,2}:\d{2}/g;

export function KeepTogether({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    parts.push(
      <span key={start} className="whitespace-nowrap">
        {match[0]}
      </span>,
    );
    last = start + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <Fragment>{parts}</Fragment>;
}

/**
 * 记录文字的规则（EA-17，Product Owner 2026-12-23、架构师 e1043；和服务器 `RecordText` 一致）：
 *
 * - 最多 12000 个 Unicode 字符（码点）：一个汉字、字母、标点、换行、emoji 码点各算 1。
 *   用 `Array.from(text).length`，**不用** `text.length`：JavaScript 的 length 是 UTF-16 单元，
 *   emoji 和部分罕用字会算 2。服务器 Pydantic 的 max_length 对 Python str 也按码点计。
 * - 首尾的空格和换行**不去掉**，也算字数。
 * - 至少要有一个非空白字符（全是空白时服务器会拒绝，存进手机前就拦住）。
 *
 * 打字记录存进手机前、核对文字提交前都用这里，所以队列里的文字一定能通过服务器的校验。
 */
export const RECORD_TEXT_MAX = 12000;

export function textLength(text: string): number {
  return Array.from(text).length;
}

export type TextCheck =
  | { ok: true; length: number }
  | { ok: false; reason: "empty" | "too_long"; length: number; over: number };

export function checkRecordText(text: string): TextCheck {
  const length = textLength(text);
  if (length > RECORD_TEXT_MAX)
    return { ok: false, reason: "too_long", length, over: length - RECORD_TEXT_MAX };
  if (!/\S/u.test(text)) return { ok: false, reason: "empty", length, over: 0 };
  return { ok: true, length };
}

/** 超长时的提示（states.md §1“打字 · 超长”）。 */
export function overLimitMessage(over: number): string {
  return `超出上限 ${over} 字，请删减。`;
}

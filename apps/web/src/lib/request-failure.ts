import { ApiError } from "./api-client";
import { FAILURE_TEXT } from "./failure-text";

/**
 * 没有明确结果的请求按原因分三种（Designer PR #41 复核）：没有回应、超时、服务器 5xx。
 * 4xx 是明确的拒绝，不走这里；调用方先判断。例外是 429（请求太频繁）：等一会儿再试就行，
 * 和 5xx 一样按“服务暂时不可用”处理。
 */
export type FailureCause = "network" | "timeout" | "server";

/** 服务器暂时不处理：5xx 和 429。 */
function isTemporary(status: number): boolean {
  return status >= 500 || status === 429;
}

export function failureCause(error: unknown): FailureCause {
  if (error instanceof ApiError) {
    if (error.code === "TIMEOUT") return "timeout";
    if (isTemporary(error.status)) return "server";
  }
  return "network";
}

/** 明确被拒绝（429 以外的 4xx）：界面显示服务器给的原因，不再猜结果。 */
export function isRejection(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status >= 400 && !isTemporary(error.status);
}

/** “重新整理”没有明确结果时的原因句（states.md §4.2 C 的补充表）。 */
export function retryUnclearReason(cause: FailureCause, statusRead: boolean): string {
  const head = statusRead ? "没能开始整理。" : "没能确认有没有开始整理。";
  const tail = {
    network: "连接不上，请检查网络后再试一次。",
    timeout: "连接超时，请再试一次。",
    server: "服务暂时不可用，请稍后再试。",
  }[cause];
  return head + tail;
}

/** 删除结果不明确、重新读取也失败时的正文。 */
export function deleteUnclearReason(cause: FailureCause): string {
  return {
    network: "连接不上，请检查网络后重新确认。",
    timeout: "连接超时，请重新确认。",
    server: "服务暂时不可用，请稍后再试。",
  }[cause];
}

/** 读取类失败的原因句（states.md 通用规则“连接出错的通用文案”；按钮是“重新读取”“重试”的地方）。 */
export function readFailureReason(cause: FailureCause): string {
  return {
    network: "连接不上，请检查网络后再试一次。",
    timeout: "连接超时，请再试一次。",
    server: "服务暂时不可用，请稍后再试。",
  }[cause];
}

/**
 * 读取类失败显示的那一句（EA-14 第 4 条）：明确的拒绝（4xx）显示服务器给的业务原因；
 * 没有回应、超时、5xx、429、返回读不懂一律用通用原因句（`failure-text.ts`），不显示服务器原文。
 */
export function readFailureText(error: unknown): string {
  if (isRejection(error) && error.message) return error.message;
  if (!(error instanceof ApiError)) return FAILURE_TEXT.unreadable;
  if (error.code === "TIMEOUT") return FAILURE_TEXT.timeout;
  if (error.status === 0) return FAILURE_TEXT.network;
  if (isTemporary(error.status)) return FAILURE_TEXT.server;
  return FAILURE_TEXT.unreadable;
}

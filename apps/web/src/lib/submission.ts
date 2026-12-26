/**
 * 提交回执（EA-22）：一次用户操作一个提交编号，重试复用；结果不明确时按编号查询是否已处理。
 *
 * 规则见 docs/ux/states.md 通用规则“提交后结果不明确”和 ADR 0014 第 7 节：
 * - 带编号的五种提交：新建展会（id）、展会设置（request_id）、存草稿（request_id）、
 *   确认客户资料（request_id）、AI 整理（attempt_id）。服务器把回执和修改写在同一个事务里，
 *   所以“有回执”就等于“已经生效”；同一个编号重发不会重复生效。
 * - 没有回应、超时或服务器 5xx：请求可能已经成功，只是回应没传回来，先查询再决定。
 * - 明确的拒绝（4xx）：服务器已经回滚，不需要查询。
 *
 * 这里只提供通用工具，本次没有接到页面上（页面按 states.md 接入时用它，EA-20）。
 */
import { ApiError, apiRequest } from "./api-client";

/** 一次用户操作的提交编号：第一次取用时生成，重试时复用；有了确定结果后 `finish()`，下一次操作换新编号。 */
export type Submission = {
  /** 当前操作的编号（UUID）。第一次调用时生成，之后（包括重试）都返回同一个。 */
  id(): string;
  /** 这次操作有了确定的结果（成功，或服务器明确拒绝）：下一次用户操作用新编号。 */
  finish(): void;
};

export function createSubmission(generate: () => string = () => crypto.randomUUID()): Submission {
  let current: string | null = null;
  return {
    id: () => (current ??= generate()),
    finish: () => {
      current = null;
    },
  };
}

/** 查询失败的原因，页面据此选读取类的通用文案（states.md“连接出错的通用文案”）。 */
export type QueryFailure = "no_response" | "timeout" | "server_error" | "unreadable";

/** 按编号查询的结果：已处理 / 没有处理 / 没能确认（查询本身失败）。 */
export type ReceiptCheck =
  { status: "done" } | { status: "not_done" } | { status: "unknown"; reason: QueryFailure };

export type ReceiptQuery = (clientIds: string[]) => Promise<unknown>;

/** 现有接口 POST /sync/receipts（只读，EA-08 也用它；请求和响应格式不变）。 */
export const queryReceipts: ReceiptQuery = (clientIds) =>
  apiRequest("/sync/receipts", {
    method: "POST",
    body: JSON.stringify({ client_ids: clientIds }),
  });

/** 没有回应、超时或服务器 5xx：结果不明确，需要按编号查询。4xx 是明确的拒绝。 */
export function isUnclear(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status === 0 || error.status >= 500;
}

/** 读取或查询失败的原因（没有回应 / 超时 / 5xx / 读不懂）。 */
export function failureReason(error: unknown): QueryFailure {
  if (error instanceof ApiError) {
    if (error.status >= 500) return "server_error";
    if (error.status === 0) return error.message.includes("超时") ? "timeout" : "no_response";
  }
  return "unreadable";
}

/** 按编号查询这次提交是否已经处理。查询失败不抛异常，返回 `unknown` 和原因。 */
export async function checkReceipt(
  id: string,
  query: ReceiptQuery = queryReceipts,
): Promise<ReceiptCheck> {
  let body: unknown;
  try {
    body = await query([id]);
  } catch (error) {
    return { status: "unknown", reason: failureReason(error) };
  }
  if (
    typeof body !== "object" ||
    body === null ||
    !Array.isArray((body as { accepted?: unknown }).accepted)
  )
    return { status: "unknown", reason: "unreadable" };
  return (body as { accepted: unknown[] }).accepted.includes(id)
    ? { status: "done" }
    : { status: "not_done" };
}

/**
 * 一次提交的结果：
 * - `succeeded`：服务器直接返回了结果；
 * - `confirmed`：回应没传回来，但查询确认已经处理——按成功处理，页面再读取一次资源拿到当前状态；
 * - `rejected`：服务器明确拒绝（4xx），显示原因；
 * - `not_done`：查询确认没有处理，显示“没 X 成功，请再试一次”，重试复用同一个编号；
 * - `unknown`：查询也失败，显示“没能确认是否 X 成功”，主按钮“重新确认”（只调用 `checkReceipt`，不重新提交）。
 */
export type SubmitOutcome<T> =
  | { status: "succeeded"; result: T }
  | { status: "confirmed" }
  | { status: "rejected"; error: ApiError }
  | { status: "not_done" }
  | { status: "unknown"; reason: QueryFailure };

/**
 * 用当前操作的编号提交；结果不明确时按编号查询。成功和明确拒绝后换新编号（`finish()`），
 * 没有处理或没能确认时保留编号，让“再试一次”复用它——即使第一次其实已经生效，重发也不会重复。
 */
export async function submitWithReceipt<T>(
  submission: Submission,
  send: (id: string) => Promise<T>,
  query: ReceiptQuery = queryReceipts,
  /** 结果不明确、开始按编号查询时调用（按钮从“正在保存…”换成“正在确认…”）。 */
  onChecking?: () => void,
): Promise<SubmitOutcome<T>> {
  const id = submission.id();
  try {
    const result = await send(id);
    submission.finish();
    return { status: "succeeded", result };
  } catch (error) {
    if (!isUnclear(error)) {
      submission.finish();
      return { status: "rejected", error: error as ApiError };
    }
  }
  onChecking?.();
  const check = await checkReceipt(id, query);
  if (check.status === "done") {
    submission.finish();
    return { status: "confirmed" };
  }
  return check;
}

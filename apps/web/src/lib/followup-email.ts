/**
 * 英文跟进邮件（EA-10）：接口类型，以及复制、打开邮箱用的文字拼接。纯函数，方便测试。
 *
 * 草稿不保存：每次打开、每次“重新生成”都请求一次。系统不代发，也不改客户资料。
 */
import { ApiError, apiRequest } from "./api-client";
import { FAILURE_TEXT } from "./failure-text";
import { leadFields } from "./lead-fields";
import { readFailureText } from "./request-failure";

export type FollowupEmail = {
  /** 客户资料里的第一个邮箱；没有时为 null，界面显示 `[Customer Email]`。 */
  to: string | null;
  subject: string;
  /** 从称呼到签名的完整正文，段落之间空一行。 */
  body: string;
  /** 正文里还没填的发件人资料，按出现顺序。 */
  placeholders: string[];
  used_fields: string[];
};

export const CUSTOMER_EMAIL = "[Customer Email]";

/** 发件人资料的占位符和界面上的叫法，按 Designer 定的列出顺序（姓名、签名、公司）。 */
export const SENDER_ITEMS = [
  { placeholder: "[Your Name]", label: "英文姓名" },
  { placeholder: "[Your Signature]", label: "签名" },
  { placeholder: "[Company Name]", label: "公司英文名" },
] as const;

/** 服务器最多用 45 秒（排队加两次模型调用），前端多等一点，避免服务器有结果时先放弃。 */
const REQUEST_TIMEOUT_MS = 50_000;

const isText = (value: unknown) => typeof value === "string";
const isTexts = (value: unknown) => Array.isArray(value) && value.every(isText);

function isFollowupEmail(body: unknown): body is FollowupEmail {
  if (typeof body !== "object" || body === null) return false;
  const row = body as Record<string, unknown>;
  return (
    (row.to === null || isText(row.to)) &&
    isText(row.subject) &&
    isText(row.body) &&
    isTexts(row.placeholders) &&
    isTexts(row.used_fields)
  );
}

/**
 * 生成一封。回 200 但内容读不懂也算失败（Designer 2026-12-25）：展馆 Wi-Fi 的登录页会用 200 加
 * 一段网页回答任何请求，`apiRequest` 这时返回 null。
 */
export async function writeFollowupEmail(leadId: string): Promise<FollowupEmail> {
  const body = await apiRequest(
    `/leads/${leadId}/followup-email`,
    { method: "POST" },
    { timeoutMs: REQUEST_TIMEOUT_MS },
  );
  if (!isFollowupEmail(body)) throw new ApiError(FAILURE_TEXT.unreadable, 200);
  return body;
}

/** “复制全文”的内容：不含收件人（Designer 定稿第 5 条）。 */
export function copyText(email: FollowupEmail): string {
  return `Subject: ${email.subject}\n\n${email.body}`;
}

/** mailto 网址的长度上限，按编码后的整个网址计（架构师 2026-12-25）。 */
export const MAILTO_MAX_CHARS = 1800;

/** 换行在 mailto 里要写成 CRLF（RFC 6068），只写 LF 时有的邮箱应用会把正文并成一段。 */
export function mailtoUrl(email: FollowupEmail, withBody: boolean): string {
  const encode = (text: string) => encodeURIComponent(text.replace(/\r?\n/g, "\r\n"));
  const url = `mailto:${encode(email.to ?? "")}?subject=${encode(email.subject)}`;
  return withBody ? `${url}&body=${encode(email.body)}` : url;
}

/** 怎么打开邮箱：太长时同时复制正文，邮箱里只带收件人和主题，不能悄悄丢掉正文（PO）。 */
export function openPlan(email: FollowupEmail): { url: string; copyBody: boolean } {
  const full = mailtoUrl(email, true);
  return full.length <= MAILTO_MAX_CHARS
    ? { url: full, copyBody: false }
    : { url: mailtoUrl(email, false), copyBody: true };
}

export function usedFieldsText(names: string[]): string {
  const labels = new Map<string, string>(leadFields);
  const used = names.flatMap((name) => labels.get(name) ?? []);
  return used.length
    ? `只用了已确认资料里的：${used.join("、")}。不会写进记录里没有的事实。`
    : "只用了已确认的资料，不会写进记录里没有的事实。";
}

export const UNCHANGED = "客户资料没有任何改动。";
const AI_FAILURES: Record<string, string> = {
  EMAIL_GENERATION_TIMEOUT: "AI 服务暂时没响应。",
  EMAIL_GENERATION_FAILED: "AI 服务暂时没响应。",
  EMAIL_MODEL_NOT_CONFIGURED: "AI 服务暂时用不了，请稍后再试。",
};

export const TOO_OFTEN = "写得太频繁了，请过一分钟再试。";

/** 服务器限制了每人每分钟的次数（429）；不是失败，也没有丢东西（PO、Designer 2026-12-25）。 */
export function writtenTooOften(error: unknown): boolean {
  return error instanceof ApiError && error.status === 429;
}

const aiFailure = (error: unknown) =>
  error instanceof ApiError && error.code ? AI_FAILURES[error.code] : undefined;

/** 整页失败的正文：太频繁和 AI 的问题用自己的说法，其他按全应用统一的原因句。 */
export function emailFailureText(error: unknown): string {
  const own = writtenTooOften(error) ? TOO_OFTEN : aiFailure(error);
  return own ? `${own}${UNCHANGED}` : readFailureText(error);
}

/**
 * 重新生成失败、草稿还在时，横幅里的原因（Designer 2026-12-25）：AI 的问题用短的说法；
 * 返回内容读不懂时不叫人刷新页面，刷新会丢掉草稿。
 */
export function keptDraftFailureText(error: unknown): string {
  const text = aiFailure(error) ?? readFailureText(error);
  return text === FAILURE_TEXT.unreadable ? FAILURE_TEXT.server : text;
}

/** 单独一个函数，测试可以替换；跳到 mailto 不会离开页面。 */
export function openMailApp(url: string): void {
  window.location.href = url;
}

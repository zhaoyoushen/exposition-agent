/**
 * 邮件验证码的共同规则（EA-SEC-06，states.md §8.3）：发送、60 秒间隔、失败分类，和“输对过找回密码的
 * 验证码”的标记。页面组件只管显示。
 */
import type { FailureReason } from "./failure-text";
import { AUTH_TIMED_OUT, getSupabase } from "./supabase";

/** signup：注册确认；recovery：找回密码。和 verifyOtp 的 type 同名。 */
export type CodeKind = "signup" | "recovery";

/** 同一邮箱两次发送的最短间隔（云端按用户限制 60 秒）。 */
export const RESEND_MS = 60_000;

/**
 * 最近一次发送的时间，只在内存里：刷新就没有了，按“没有记录”处理。
 * 按“种类 + 邮箱”记：注册和找回密码是两封不同的邮件，刚发过注册的码不能让用户拿去找回密码。
 */
const sentAt = new Map<string, number>();
const sentKey = (kind: CodeKind, email: string) => `${kind}:${email.trim().toLowerCase()}`;

export function recordSent(kind: CodeKind, email: string, now = Date.now()): void {
  sentAt.set(sentKey(kind, email), now);
}

/** 还要等几秒才能再发；0 表示现在就能发。 */
export function secondsUntilResend(kind: CodeKind, email: string, now = Date.now()): number {
  const at = sentAt.get(sentKey(kind, email));
  if (at === undefined) return 0;
  return Math.min(60, Math.max(0, Math.ceil((at + RESEND_MS - now) / 1000)));
}

/**
 * 认证请求的失败分三类：
 * - too-soon：两次发信隔得太近。只有注册过的邮箱会得到它，所以页面**不能**显示，一律当作已发送；
 * - refused：服务器明确拒绝（4xx），`code` 是 GoTrue 的错误码，`status` 429 表示尝试太频繁；
 * - failed：没有回应、超时或 5xx，结果不明确。
 */
export type AuthFailure =
  | { kind: "too-soon" }
  | { kind: "refused"; code: string; status: number }
  | { kind: "failed"; reason: FailureReason };

export function classifyAuthError(error: unknown): AuthFailure {
  const {
    message = "",
    status = 0,
    code = "",
  } = (error ?? {}) as {
    message?: string;
    status?: number;
    code?: string;
  };
  if (message.includes(AUTH_TIMED_OUT)) return { kind: "failed", reason: "timeout" };
  if (!status) return { kind: "failed", reason: "network" };
  if (status >= 500) return { kind: "failed", reason: "server" };
  if (code === "over_email_send_rate_limit") return { kind: "too-soon" };
  return { kind: "refused", code, status };
}

/** 发送的结果。recent：这个浏览器 60 秒内给这个邮箱发过，这次没有请求服务器。 */
export type SendResult = { kind: "sent" | "recent" } | { kind: "failed"; reason: FailureReason };

/** 发一封验证码。没注册过的邮箱同样得到 sent。 */
export async function sendCode(kind: CodeKind, email: string): Promise<SendResult> {
  if (secondsUntilResend(kind, email) > 0) return { kind: "recent" };
  try {
    const auth = getSupabase().auth;
    const { error } =
      kind === "signup"
        ? await auth.resend({ type: "signup", email })
        : await auth.resetPasswordForEmail(email);
    if (error) throw error;
  } catch (error) {
    const failure = classifyAuthError(error);
    if (failure.kind !== "too-soon")
      return { kind: "failed", reason: failure.kind === "failed" ? failure.reason : "server" };
  }
  recordSent(kind, email);
  return { kind: "sent" };
}

/**
 * 把 `userId` 的密码设成 `password`。注册路和“设置新密码”页共用。
 *
 * - not-me：浏览器里现在登录的已经不是这个人（另一个标签页换了账号，会话是共用的），什么都不改——
 *   否则会把别人的密码改掉；
 * - same：和现在的密码一样（GoTrue 422 same_password）。
 */
export type SetPasswordResult =
  { kind: "done" | "same" | "too-weak" | "not-me" } | { kind: "failed"; reason: FailureReason };

export async function setPassword(userId: string, password: string): Promise<SetPasswordResult> {
  try {
    const auth = getSupabase().auth;
    const current = await auth.getSession();
    if (current.error) throw current.error;
    if (current.data.session?.user.id !== userId) return { kind: "not-me" };
    const { error } = await auth.updateUser({ password });
    if (error) throw error;
    return { kind: "done" };
  } catch (error) {
    const failure = classifyAuthError(error);
    if (failure.kind === "refused" && failure.code === "same_password") return { kind: "same" };
    if (failure.kind === "refused" && failure.code === "weak_password") return { kind: "too-weak" };
    return { kind: "failed", reason: failure.kind === "failed" ? failure.reason : "server" };
  }
}

/** “这个标签页输对过找回密码的验证码”的标记：谁、什么时候。不是凭证，只决定显不显示表单。 */
export const RECOVERY_MARK_KEY = "recovery-verified";
export const RECOVERY_MARK_MS = 10 * 60_000;

export function markRecovered(userId: string, now = Date.now()): void {
  try {
    sessionStorage.setItem(RECOVERY_MARK_KEY, JSON.stringify({ userId, at: now }));
  } catch {
    // 写不了 sessionStorage：设置新密码页会让用户重新获取验证码。
  }
}

/** 标记属于这个账号，而且不超过 10 分钟。 */
export function recoveredRecently(userId: string, now = Date.now()): boolean {
  try {
    const mark = JSON.parse(sessionStorage.getItem(RECOVERY_MARK_KEY) ?? "null") as {
      userId?: unknown;
      at?: unknown;
    } | null;
    if (mark?.userId !== userId || typeof mark.at !== "number") return false;
    return now >= mark.at && now - mark.at < RECOVERY_MARK_MS;
  } catch {
    return false;
  }
}

/** 改好密码、退出登录时清掉。 */
export function clearRecoveryMark(): void {
  try {
    sessionStorage.removeItem(RECOVERY_MARK_KEY);
  } catch {
    // 读写不了时本来就没有标记。
  }
}

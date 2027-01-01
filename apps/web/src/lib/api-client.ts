/** HTTP 客户端：负责传输、超时和错误，业务页面不直接处理供应商响应。 */
import type { Session } from "@supabase/supabase-js";
import { FAILURE_TEXT } from "./failure-text";
import { retryAfterSeconds } from "./retry-after";
import { loginRefused } from "./login-refusal";
import { hasStoredSession } from "./stored-session";
import { getSupabase } from "./supabase";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
    /** 后端错误信封里的稳定错误码（如 INVITE_INVALID、HAS_CUSTOMER_DATA），页面按它分支。 */
    public readonly code?: string,
    /** 给界面显示的附加字段（如切换团队被拒时的 team_name）；没有时为 undefined。 */
    public readonly details?: Record<string, unknown>,
    /** 429 时服务器要求等待的秒数（`Retry-After` 的整数写法）；没有或读不懂时为 undefined。 */
    public readonly retryAfter?: number,
    /**
     * true：这个失败不是我们服务器对这次请求内容的明确拒绝——回答不是本应用的错误格式（代理的拒绝页、
     * 登录页、网关自己的回答），或者服务器自己说可以重试（`retryable`）。本机队列据此保留内容（EA-CLOUD-06）。
     */
    public readonly noVerdict: boolean = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 是不是我们服务器给的明确拒绝：错误信封（后端 `presentation/errors.py`）的 `code`、`message` 是文字，
 * `retryable` 是 false。别家网关的 JSON 也常有 `code` 和 `message`，所以 `retryable` 必须在；
 * `retryable` 为 true（例如 409 RETRY：两个请求撞在一起，已回滚）是服务器请我们再试，不是拒绝。
 */
function isVerdict(error: Record<string, unknown> | null): boolean {
  return (
    typeof error?.code === "string" &&
    typeof error.message === "string" &&
    error.retryable === false
  );
}

/**
 * 没有我们的错误格式也算明确拒绝的状态码（PO 2026-12-31，架构师同日书面通过：
 * https://github.com/zhaoyoushen/exposition-agent/pull/81#issuecomment-8259062136）：网关自己回的 413 正文太大、
 * 431 请求头太大。原样再传结果一样，不能反复试到第 30 天。只看状态码，不看 `Server` 头：前面再有一层
 * 代理时那个头会被换掉。
 */
const GATEWAY_REFUSALS = new Set([413, 431]);

/**
 * 团队成员身份（ADR 0014）：首次请求前调用 GET /me，后端在没有团队时自动建个人团队，
 * 并返回 membership_epoch。创建内容的写接口必须在 X-Membership-Epoch 头里带上它；
 * 被移出团队或 epoch 过期时清除缓存，下次请求重新获取。按登录用户缓存，换账号即失效。
 */
type Membership = { userId: string; epoch: string };
let membership: Promise<Membership> | null = null;
let membershipUser: string | null = null;

// 创建内容的写接口：新建展会、新建客户、提交记录、提交核对后的文字（EA-07）。
const EPOCH_PATHS = [
  /^\/exhibitions$/,
  /^\/exhibitions\/[^/]+\/leads$/,
  /^\/conversations\/[^/]+\/messages$/,
  /^\/me\/pending\/review$/,
];

function needsEpoch(path: string, init: RequestInit): boolean {
  return (init.method ?? "GET").toUpperCase() === "POST" && EPOCH_PATHS.some((re) => re.test(path));
}

/** 读取类请求最长等多久（调用方没有另外指定时）。 */
const DEFAULT_TIMEOUT_MS = 8000;

/**
 * 自己计时（EA-CLOUD-06，QA EA-QA-46）：结果由好几个请求共用，调用方的时限只掐断调用方自己的请求。
 * 不计时的话，`/me` 一直没有回应时后面的请求都跟着等，本机队列停在“正在上传”，重新打开才恢复。
 * 时限和直接读 `/me` 相同；到时按原有的超时失败处理，缓存清掉，下一次请求重新读。
 */
async function loadMembership(token: string, userId: string): Promise<Membership> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  try {
    return await readMembership(token, userId, controller.signal);
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    throw new ApiError(
      FAILURE_TEXT.timeout,
      0,
      undefined,
      "TIMEOUT",
      undefined,
      undefined,
      true, // 和下面一样，说明不了接下来那个请求的内容
    );
  } finally {
    clearTimeout(timer);
  }
}

async function readMembership(
  token: string,
  userId: string,
  signal: AbortSignal,
): Promise<Membership> {
  const response = await fetch("/api/v1/me", {
    cache: "no-store",
    signal,
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok || !isRecord(body) || typeof body.membership_epoch !== "string") {
    if (response.status === 401) window.dispatchEvent(new Event("auth-expired"));
    throw new ApiError(
      "暂时无法加载团队信息，请稍后重试。",
      response.status,
      undefined,
      undefined,
      undefined,
      retryAfterSeconds(response),
      true, // 读不到 /me 说明不了接下来那个请求的内容（包括 200 的登录页）
    );
  }
  return { userId, epoch: body.membership_epoch };
}

function currentMembership(token: string, userId: string): Promise<Membership> {
  if (!membership || membershipUser !== userId) {
    membershipUser = userId;
    membership = loadMembership(token, userId).catch((error: unknown) => {
      membership = null;
      throw error;
    });
  }
  return membership;
}

/**
 * 不先读 /me 的路径。/me 自己不需要；/health 不需要登录。邀请的核对和接受（EA-03b 第 30 条）：
 * 读 /me 时服务器会给没有团队的人自动建一个空的个人团队，新同事核对邀请前就会多出一个
 * “加入时会被删除”的团队，确认页会错误地显示三句版。这两个接口也不需要 X-Membership-Epoch。
 */
// GET/PATCH /team 也不需要 epoch；接受邀请结果不明确后要读“我现在在哪个团队”（D4，QA EA-QA-19 F1），
// 这时不能先读 /me——没有团队的人会被自动建一个个人团队（同上）。
const NO_MEMBERSHIP_PATHS = new Set(["/me", "/invites/preview", "/invites/accept", "/team"]);

/** 手机上存着登录，但令牌过期了、这时换不了新的：请求没有发出（EA-M1A-04，ADR 0020）。 */
export const SESSION_UNREACHABLE = "SESSION_UNREACHABLE";

/**
 * 读登录会话，最多等到 `signal` 中止（auth-js 换不到新的时要重试约 30 秒）。三种结果：
 * - 有会话：返回它；
 * - 没有会话，但手机上还存着登录，或者等到了时限：`SESSION_UNREACHABLE`，按没有网络处理。用户看到的是
 *   网络的原因，不是“请先登录”——他登录着，只是现在连不上；
 * - 真的没有登录，或登录在这一页上被明确拒绝了：401。被拒绝以后页面可能还留着正在打的字，
 *   这期间不再发任何业务请求（架构师审草案第 4 点）。
 */
async function currentSession(signal: AbortSignal): Promise<Session> {
  if (loginRefused()) throw new ApiError("登录已过期，请重新登录。", 401);
  const aborted = new Promise<null>((resolve) =>
    signal.addEventListener("abort", () => resolve(null), { once: true }),
  );
  const answer = await Promise.race([getSupabase().auth.getSession(), aborted]);
  if (answer?.data.session && !answer.error) return answer.data.session;
  if (loginRefused()) throw new ApiError("登录已过期，请重新登录。", 401);
  if (answer === null || hasStoredSession())
    throw new ApiError(
      FAILURE_TEXT.network,
      0,
      undefined,
      SESSION_UNREACHABLE,
      undefined,
      undefined,
      true,
    );
  throw new ApiError("请先登录。", 401);
}

/** `beforeSend` 返回 false：请求没有发出。 */
export const CANCELLED = "CANCELLED";

/** 登录会话已经不是这次请求要代表的账号（`expectedUser`）：请求没有发出。 */
export const ACCOUNT_CHANGED = "ACCOUNT_CHANGED";
const ACCOUNT_CHANGED_TEXT = "这个浏览器里登录的账号已经换了，内容没有提交。请刷新页面。";

export function resetMembership(): void {
  membership = null;
  membershipUser = null;
}

export async function apiRequest(
  path: string,
  init: RequestInit = {},
  options: {
    timeoutMs?: number;
    blob?: boolean;
    /** 同时返回响应头（例如导出的 X-Export-Rows，EA-19）：返回 `{ blob, headers }`。 */
    withHeaders?: boolean;
    /**
     * 本机队列上传（EA-08）：用**存下那一刻**的 epoch，而不是当前 `/me` 的值（e664 第 4 点）。
     * 被移除之前存下的内容不能借新的标识传上去，服务器会返回 409 MEMBERSHIP_EPOCH_MISMATCH。
     */
    membershipEpoch?: string;
    /**
     * 这次请求应该代表哪个账号（EA-08 D1，QA EA-QA-21、架构师）：本机队列传内容的所有人
     * （`owner_user_id`），核对文字页传打开页面时的账号。同一个浏览器的另一个标签页换了账号时，
     * 共用的登录会话已经是别人的——读到令牌的这一刻比较，不一样就**什么都不发**，
     * 抛 `ACCOUNT_CHANGED`（401）。只在请求开始前检查不够：检查和读令牌之间账号可能刚好换掉。
     */
    expectedUser?: string;
    /**
     * 发出前的最后核对（EA-08，架构师审阅 568232d）：在读完令牌和成员身份之后、`fetch` 之前调用。
     * 读令牌可能要等很久（离线时 auth-js 刷新令牌的退避重试约 25 秒），等的期间内容可能已被放弃；
     * 返回 false 就什么都不发，抛 `CANCELLED`。本机队列用它核对“这一轮没被叫停、这条内容还在”。
     */
    beforeSend?: () => boolean | Promise<boolean>;
  } = {},
): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const headers = new Headers(init.headers);
    headers.set("Accept", "application/json");
    if (path !== "/health") {
      const session = await currentSession(controller.signal);
      if (options.expectedUser && session.user.id !== options.expectedUser)
        throw new ApiError(ACCOUNT_CHANGED_TEXT, 401, undefined, ACCOUNT_CHANGED);
      headers.set("Authorization", `Bearer ${session.access_token}`);
      if (!NO_MEMBERSHIP_PATHS.has(path)) {
        const member = await currentMembership(session.access_token, session.user.id);
        if (needsEpoch(path, init))
          headers.set("X-Membership-Epoch", options.membershipEpoch ?? member.epoch);
      }
    }
    if (options.beforeSend && !(await options.beforeSend()))
      throw new ApiError("已取消，没有发出。", 0, undefined, CANCELLED);
    if (init.body && !headers.has("Content-Type") && !(init.body instanceof Blob))
      headers.set("Content-Type", "application/json");
    // 自动刷新由 Supabase SDK 管理，业务客户端不自动重试有副作用的请求。
    const response = await fetch(`/api/v1${path}`, {
      ...init,
      cache: "no-store",
      signal: controller.signal,
      headers,
    });
    if (response.ok && options.blob) {
      const blob = await response.blob();
      // withHeaders：调用方还要读响应头（例如导出的 X-Export-Rows，EA-19），返回 { blob, headers }。
      return options.withHeaders ? { blob, headers: response.headers } : blob;
    }
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status === 401) window.dispatchEvent(new Event("auth-expired"));
      const error = isRecord(body) && isRecord(body.error) ? body.error : null;
      if (error?.code === "TEAM_MEMBERSHIP_REVOKED" || error?.code === "MEMBERSHIP_EPOCH_MISMATCH")
        resetMembership();
      // 5xx 不显示服务器给的原文（可能是开发用语），一律用通用原因句；4xx 是业务原因，照常显示。
      const message =
        response.status >= 500
          ? FAILURE_TEXT.server
          : typeof error?.message === "string"
            ? error.message
            : FAILURE_TEXT.unreadable;
      throw new ApiError(
        message,
        response.status,
        response.headers.get("X-Request-ID") ?? undefined,
        typeof error?.code === "string" ? error.code : undefined,
        isRecord(error?.details) ? error.details : undefined,
        retryAfterSeconds(response),
        !isVerdict(error) && !GATEWAY_REFUSALS.has(response.status),
      );
    }
    return body;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    // 两种都没有 HTTP 状态（status 0）；用 code 区分超时和完全没有回应，界面按它选通用文案
    // （states.md 通用规则“连接出错的通用文案”）。
    if (controller.signal.aborted) {
      throw new ApiError(FAILURE_TEXT.timeout, 0, undefined, "TIMEOUT");
    }
    throw new ApiError(FAILURE_TEXT.network, 0, undefined, "NETWORK");
  } finally {
    clearTimeout(timeout);
  }
}

/** 一次性录音的 SSE 传输。中间文字只用于预览，只有 succeeded 才返回可保存的原文。 */
export async function streamTranscription(
  path: string,
  blob: Blob,
  onPartial: (text: string) => void,
): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);
  try {
    const session = await currentSession(controller.signal);
    await currentMembership(session.access_token, session.user.id);
    const response = await fetch(`/api/v1${path}?stream=true`, {
      method: "POST",
      body: blob,
      cache: "no-store",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        "Content-Type": blob.type,
        Accept: "text/event-stream",
      },
    });
    if (!response.ok || !response.body) {
      if (response.status === 401) window.dispatchEvent(new Event("auth-expired"));
      throw new ApiError("转写请求失败，请重新录制或使用文字输入。", response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let result = "";
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
      if (buffer.length > 65536) throw new Error("转写响应过长，请重新录制。");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const event = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const data = event
          .split("\n")
          .find((line) => line.startsWith("data: "))
          ?.slice(6);
        if (data) {
          const message: unknown = JSON.parse(data);
          if (!isRecord(message)) throw new Error("转写响应无效。");
          if (message.status === "partial" && typeof message.text === "string")
            onPartial(message.text);
          else if (message.status === "succeeded" && typeof message.original_text === "string")
            result = message.original_text;
          else if (message.status === "failed")
            throw new Error("转写未完成，请重新录制或使用文字输入。");
          else throw new Error("转写响应无效。");
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (done) break;
    }
    if (!result.trim()) throw new Error("转写未完成，请重新录制或使用文字输入。");
    return result;
  } catch (error) {
    if (error instanceof ApiError && error.code === SESSION_UNREACHABLE) throw error;
    if (controller.signal.aborted) throw new ApiError("转写超时，请重新录制或使用文字输入。", 0);
    if (error instanceof Error) throw error;
    throw new Error("转写失败，请重新录制或使用文字输入。");
  } finally {
    clearTimeout(timeout);
  }
}

export type HealthResponse = {
  status: "ok";
  service: string;
  version: string;
  timestamp: string;
  request_id: string;
};

export async function getHealth(): Promise<HealthResponse> {
  const body = await apiRequest("/health");
  // TS 类型不会在运行时验证 JSON。M0 显式验证响应，避免把代理页面误当成功。
  if (
    !isRecord(body) ||
    body.status !== "ok" ||
    typeof body.service !== "string" ||
    typeof body.version !== "string" ||
    typeof body.timestamp !== "string" ||
    typeof body.request_id !== "string"
  ) {
    throw new ApiError(FAILURE_TEXT.unreadable, 200);
  }
  return body as HealthResponse;
}

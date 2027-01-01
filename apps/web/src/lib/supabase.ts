/** 浏览器只持有可公开的项目 key。用户权限由 Auth + Python + 数据库 RLS 决定。 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { limitWait } from "./local-queue/sync";
import { noteRefreshRefused } from "./login-refusal";
import { retryAfterSeconds } from "./retry-after";
import { AUTH_STORAGE_KEY, storedSessionExpiring } from "./stored-session";

export { AUTH_STORAGE_KEY };

/**
 * 构建时写入 NEXT_PUBLIC_SUPABASE_URL=same-origin 时，浏览器把当前页面地址当作 Supabase 地址，
 * 由网关在同域转发 /auth/v1/*。用于局域网 HTTPS 和临时隧道真机测试：
 * 页面地址（局域网 IP、随机隧道域名）每次可能不同，而 NEXT_PUBLIC_* 在构建时固定，
 * 不能为每个地址重新构建镜像；同域也避免了手机访问 127.0.0.1 和跨域问题。
 * 其他值原样返回，普通本地开发和公网部署行为不变。
 */
export const SAME_ORIGIN = "same-origin";
export function resolveSupabaseUrl(
  configured: string | undefined,
  pageOrigin: string | undefined,
): string | undefined {
  return configured === SAME_ORIGIN ? pageOrigin : configured;
}

/** 退出请求最多等多久（QA EA-QA-21 第 4 次中期 ②）：卡住时按“没有回应”处理，在本机完成退出。 */
export const LOGOUT_TIMEOUT_MS = 5000;

/** 最近一次退出请求的结果：`response` 收到了任何 HTTP 回答（含 401、500）；`network` fetch 失败；`timeout` 超时。 */
export type LogoutOutcome = "response" | "network" | "timeout";
let logoutOutcome: LogoutOutcome | null = null;

/** 取出并清掉最近一次退出请求的结果（没有发过请求时 null）。 */
export function takeLogoutOutcome(): LogoutOutcome | null {
  const outcome = logoutOutcome;
  logoutOutcome = null;
  return outcome;
}

/** 验证码和密码相关请求的时限（EA-SEC-06）。注册、发送时服务器要先把邮件交给邮件服务，所以比业务接口长。 */
export const AUTH_TIMEOUT_MS = 15_000;
/** 超时的错误文字：auth-js 会把 fetch 的错误信息原样放进 AuthRetryableFetchError，页面据此区分超时和断网。 */
export const AUTH_TIMED_OUT = "auth request timed out";

function isCodeRequest(url: string, method = "GET"): boolean {
  return (
    /\/auth\/v1\/(verify|resend|recover|signup)(\?|$)/.test(url) ||
    (method.toUpperCase() === "PUT" && /\/auth\/v1\/user(\?|$)/.test(url))
  );
}

/** 到时限就真的中止请求：不能只在页面上放弃等待，否则迟到的回应会在页面说“没能确认”之后让人登录。 */
async function fetchWithLimit(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, AUTH_TIMEOUT_MS);
  init?.signal?.addEventListener("abort", () => controller.abort());
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } catch (error) {
    throw timedOut ? new Error(AUTH_TIMED_OUT) : error;
  } finally {
    clearTimeout(timer);
  }
}

/** 认证服务拒绝这份登录时可能用的状态码；别的 4xx（408、409、425、429……）都不说明登录失效。 */
const REFUSAL_STATUS = new Set([400, 401, 403, 404, 422]);
/** 429 没有给 `Retry-After` 时等多久（秒）。 */
const REFRESH_WAIT_SECONDS = 60;
/** 收到 429 之后，到这个时刻之前不再发换新登录的请求。 */
let refreshWaitUntil = 0;

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 是不是认证服务（GoTrue）自己的明确拒绝：状态码在上面那几个里，正文是它的 JSON，带文字的错误码。 */
function isRefusal(status: number, body: Record<string, unknown> | null): boolean {
  return (
    REFUSAL_STATUS.has(status) &&
    (typeof body?.error_code === "string" || typeof body?.code === "string")
  );
}

/**
 * 换新登录（EA-M1A-04，ADR 0020）。输入和 `fetch` 一样；只有两种回答交给 auth-js：带着新登录的 2xx，
 * 和认证服务的明确拒绝。其余一律抛错，也就是“没有回应”：auth-js 收到抛错只会稍后再试，登录留在手机上；
 * 收到任何别的回答（代理的 403 网页、500、200 的登录页）它都会把登录删掉。
 *
 * - 最多等 `AUTH_TIMEOUT_MS`，包括读正文：一条不断开的死连接会让 auth-js 一直等，内容就一直传不上去；
 * - 429：等 `Retry-After`（上下限和本机队列相同，没有给时 60 秒），这段时间里直接失败，不发请求；
 * - 明确拒绝、访问令牌也已经过期：auth-js 接下来会删掉登录，先记下是这个页面自己收到的。
 */
async function refreshWithLimit(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (Date.now() < refreshWaitUntil) throw new TypeError("refresh rate limited: not sent");
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(AUTH_TIMED_OUT));
    }, AUTH_TIMEOUT_MS);
  });
  init?.signal?.addEventListener("abort", () => controller.abort());
  const read = async () => {
    const answer = await fetch(input, { ...init, signal: controller.signal });
    return { answer, text: await answer.text() };
  };
  try {
    const { answer, text } = await Promise.race([read(), timeout]);
    if (answer.status === 429) {
      const seconds = retryAfterSeconds(answer) ?? REFRESH_WAIT_SECONDS;
      refreshWaitUntil = Date.now() + limitWait(seconds, 1);
    }
    const body = jsonObject(text);
    const refused = isRefusal(answer.status, body);
    const renewed =
      answer.ok && typeof body?.access_token === "string" && typeof body.refresh_token === "string";
    if (!refused && !renewed) throw new TypeError(`refresh: no clear answer (${answer.status})`);
    // 留 1 秒余量：auth-js 稍后才看令牌过没过期。
    if (refused && storedSessionExpiring(1000)) noteRefreshRefused();
    return new Response(text, { status: answer.status, headers: answer.headers });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 给 Supabase 用的 fetch：换新登录见 `refreshWithLimit`；退出请求（`/auth/v1/logout`）加时限、记下原始结果。auth-js 把 5xx
 * 和网络失败都归成“可重试的 fetch 错误”，分不清“服务器回答了 500”和“根本没回应”，所以在这里看原始结果
 * （QA ①）。时限到了就中止请求，auth-js 照常删掉本机会话（`signOut` 不管请求结果都会删）。
 */
export async function authFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  // 退出之后（存储里已经没有会话）不再发刷新令牌的请求：离线退出时 auth-js 可能还在退避重试刷新，
  // 联网后那一次重试会带着旧账号的刷新令牌发出去。正常的刷新一定有存着的会话，不受影响。
  if (/\/auth\/v1\/token\?(.*&)?grant_type=refresh_token/.test(url)) {
    if (!hasStoredSession()) throw new TypeError("signed out: refresh not sent");
    return refreshWithLimit(input, init);
  }
  if (isCodeRequest(url, init?.method)) return fetchWithLimit(input, init);
  if (!/\/auth\/v1\/logout(\?|$)/.test(url)) return fetch(input, init);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, LOGOUT_TIMEOUT_MS);
  init?.signal?.addEventListener("abort", () => controller.abort());
  try {
    const response = await fetch(input, { ...init, signal: controller.signal });
    logoutOutcome = "response";
    return response;
  } catch (error) {
    logoutOutcome = timedOut ? "timeout" : "network";
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * auth-js 存 PKCE code verifier 的键（EA-SEC-06）。2.116.0 有三种：`<键>-code-verifier`（最近一次）、
 * `<键>-flow-<编号>-code-verifier`（每次注册、找回密码、重新发送各一个）、`<键>-flows-code-verifier`（编号索引）。
 */
function isVerifierKey(key: string): boolean {
  return key.startsWith(`${AUTH_STORAGE_KEY}-`) && key.endsWith("-code-verifier");
}

/**
 * 退出时删掉所有 verifier。按键名删，不看 auth-js 的索引：两个标签页同时发起时索引会漏掉一个
 * （auth-js 源码 `storePKCEVerifier` 的说明），离线退出时 auth-js 根本没机会清。
 */
export function removeStoredVerifiers(storage: Storage | undefined = safeLocalStorage()): void {
  if (!storage) return;
  try {
    for (const key of Object.keys(storage)) if (isVerifierKey(key)) storage.removeItem(key);
  } catch {
    // 存储读写不了：verifier 单独不能登录，不影响退出。
  }
}

/** supabase-js 默认存储键（改成固定键之前用的）：`sb-<主机名第一段>-auth-token`，PKCE 时还有 `-code-verifier`。 */
const LEGACY_AUTH_KEY = /^sb-.+-auth-token(-code-verifier)?$/;

/**
 * 删掉旧存储键下的登录会话（QA EA-QA-21）：改成 `ea-auth-session` 之后，旧键里的会话没人再读，可是它带着
 * 服务器仍然接受的刷新令牌，退出也清不到它。建客户端时和退出时都删，只删匹配旧格式的键，不碰
 * `ea-auth-session`。返回删掉了哪些键。
 */
export function removeLegacyAuthKeys(storage: Storage | undefined = safeLocalStorage()): string[] {
  if (!storage) return [];
  const keys: string[] = [];
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key !== AUTH_STORAGE_KEY && LEGACY_AUTH_KEY.test(key)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // 存储读写不了：没有可删的。
    return [];
  }
  return keys;
}

function hasStoredSession(): boolean {
  try {
    return safeLocalStorage()?.getItem(AUTH_STORAGE_KEY) != null;
  } catch {
    return true;
  }
}

function safeLocalStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

let client: SupabaseClient | undefined;
export function getSupabase(): SupabaseClient {
  const url = resolveSupabaseUrl(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    typeof window === "undefined" ? undefined : window.location.origin,
  );
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("本地认证服务尚未配置，请先完成开发环境初始化。");
  if (!client) removeLegacyAuthKeys();
  client ??= createClient(url, key, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      // EA-SEC-06：任何页面都不从地址里读登录凭证（implicit 的 #access_token、PKCE 的 ?code= 都不读）。
      // 注册确认和找回密码只用邮件里的验证码（verifyOtp）。
      flowType: "pkce",
      detectSessionInUrl: false,
      storageKey: AUTH_STORAGE_KEY,
    },
    global: { fetch: authFetch },
  });
  return client;
}

export function authMessage(message: string): string {
  if (message.includes("Invalid login")) return "邮箱或密码不正确。";
  if (/rate|security purposes/i.test(message)) return "操作较频繁，请稍后重试。";
  if (/already registered/i.test(message)) return "此邮箱已注册，请直接登录。";
  return "操作未完成，请检查输入和认证服务后重试。";
}

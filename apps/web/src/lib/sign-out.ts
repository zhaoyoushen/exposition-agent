/**
 * 退出这台手机上的登录（EA-08 验收 8，ea08c 第 5 点）。
 *
 * `signOut({ scope: "local" })` 只退出这个浏览器，不让账号在别的设备上掉线。supabase-js 2.116.0
 * （auth-js 2.116.0，`GoTrueClient._signOut`）的行为：先请求服务器撤销会话，**不管请求成功与否都删掉本机
 * 会话**（401/403/404 当作成功；其他错误删掉会话后返回错误）。所以没有网络时：本机已经退出，只是通知
 * 服务器失败。这里以“本机还有没有会话”为准：没有了就是已退出（通知服务器尽力而为，失败不提示）；
 * 还有（例如本地存储写不了）才返回“没能退出，请再试一次。”。
 *
 * 只在用户主动退出（§8.2 面板走完）时调用。登录过期造成的被动退出走 `auth-provider.tsx`，不清本机内容。
 *
 * 退出成功后还删掉这个账号留在手机上的三样东西（QA EA-QA-21，架构师确认）：外壳的离线副本
 * `shell:<账号>`（完整的 `/me`：团队、公司背景、产品术语）、看过的数据去向说明 `notice_seen:<账号>`、
 * 最后登录的账号 `last_session_user`，以及已删除的内容清单和提醒标记（`clearAccountRecords`），
 * 还有上手引导的三个标记（EA-21，`onboardingKeys`：引导做过、两张首页提示卡不再出现）。主动退出就是“这台手机不再给这个人用”，这些不该留给下一个人；
 * 被动的登录过期不删（还是同一个人，重新登录后要接着用）。删不掉（存储坏了）不影响退出。
 */
import { clearRecoveryMark } from "./email-code";
import { clearAccountRecords, deleteMeta, getMeta } from "./local-queue/store";
import { onboardingKeys } from "./onboarding";
import {
  AUTH_STORAGE_KEY,
  getSupabase,
  removeLegacyAuthKeys,
  removeStoredVerifiers,
  takeLogoutOutcome,
} from "./supabase";

/** 手机上按账号存的小数据的键（外壳、录音前说明、登录页“登录已过期”横幅用）。 */
export const LAST_SESSION_KEY = "last_session_user";
export const shellSnapshotKey = (userId: string) => `shell:${userId}`;
export const noticeSeenKey = (userId: string) => `notice_seen:${userId}`;

async function forgetAccount(userId: string): Promise<void> {
  // 上手引导的三个标记（EA-21）也按账号记在手机上，主动退出时一起删：之后再登录只出现试录那一步。
  const keys = [shellSnapshotKey(userId), noticeSeenKey(userId), ...onboardingKeys(userId)];
  // 最后登录的账号只在是这个人时删（另一个标签页可能刚换成别人登录）。
  if ((await getMeta<string>(LAST_SESSION_KEY).catch(() => null)) === userId)
    keys.push(LAST_SESSION_KEY);
  await deleteMeta(keys);
  // 已删除的内容清单（有客户名称和记录时间）和提醒标记：验收 6“保留到退出登录”——主动退出成功后
  // 一律清，不管退出前有没有本机内容（架构师 2026-12-23 第 3 点）。
  await clearAccountRecords(userId);
}

export async function signOutThisDevice(): Promise<string | null> {
  return (await signOutWithStatus()).failure;
}

/**
 * 退出，并说明这时是不是离线（PO 验收 8；QA EA-QA-21 第 3、4 次中期）：`offline` 只用不花额外等待的信号——
 * 通知服务器的退出请求**没有任何回应**（fetch 失败，或 5 秒时限到了，见 `authFetch`）。收到任何 HTTP
 * 回答（401、403、500……）都算在线，照常转到登录页。没发出请求（例如本机已经没有会话）时才看
 * `navigator.onLine`。不为此再去请求登录页：在线退出要和以前一样立刻转到登录页。
 */
export async function signOutWithStatus(): Promise<{ failure: string | null; offline: boolean }> {
  const auth = getSupabase().auth;
  // 明知离线、令牌又已过期（或在 auth-js 的 90 秒余量内）：`getSession()` 和 `signOut()` 都会先去刷新令牌，
  // 按退避重试约 25 秒才返回，而且什么都不删。这时两个都不调，直接走下面“存储里还有会话就删”的路。
  const offlineExpired = refreshImpossible();
  let userId = storedUserId();
  takeLogoutOutcome();
  if (!offlineExpired) {
    const before = await auth.getSession().catch(() => ({ data: { session: null } }));
    // 令牌过期又离线时 `getSession()` 读不出会话：账号退回用存储里那份会话的。
    userId = before.data.session?.user.id ?? userId;
    try {
      await auth.signOut({ scope: "local" });
    } catch {
      // 网络层的异常：下面按本机会话是否还在判断。
    }
  }
  const outcome = takeLogoutOutcome();
  let offline =
    outcome === null
      ? typeof navigator !== "undefined" && navigator.onLine === false
      : outcome !== "response";
  // 退出成功的标准是**存储里没有会话**，不看 `getSession()`（架构师 2026-12-23）：离线且访问令牌已过期时，
  // auth-js 的 `signOut()` 先去刷新令牌、没有回应就原样返回错误——不发退出请求、不删会话、不发 SIGNED_OUT；
  // 这时 `getSession()` 也返回“没有会话”，可是会话（连同刷新令牌）还在 localStorage 里，联网后打开任何页面
  // 都会被刷新回来。所以直接检查存储，还在就直接删（技术提案 §8.2 第 3 步）。这种情况一律按离线处理：
  // 没有 SIGNED_OUT，认证层内存里还拿着旧会话，只能整页离开（“已退出登录”页），不能在应用内转到登录页。
  if (storedSession()) {
    removeStoredSession();
    offline = true;
  }
  if (storedSession()) return { failure: "没能退出，请再试一次。", offline };
  // 旧存储键下可能还留着一份会话（带刷新令牌）：退出时一起删。
  removeLegacyAuthKeys();
  // 不管会话是 auth-js 删的还是上面直接删的，PKCE 的 verifier 都一起清（EA-SEC-06）。
  removeStoredVerifiers();
  // 直接删存储时没有 SIGNED_OUT 事件，标记要在这里清。
  clearRecoveryMark();
  if (userId) await forgetAccount(userId).catch(() => undefined);
  return { failure: null, offline };
}

/** 浏览器存储里还有没有登录会话（读不了存储时按“没有”）。 */
function storedSession(): boolean {
  try {
    return localStorage.getItem(AUTH_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

/** auth-js 认为需要先刷新的余量（`EXPIRY_MARGIN_MS`，2.116.0 是 3 × 30 秒）。 */
const EXPIRY_MARGIN_MS = 90_000;

/** 存储里的会话已经过期或在余量内（`signOut()` 会先去刷新它）。 */
function storedSessionExpiring(): boolean {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    const at = raw ? (JSON.parse(raw) as { expires_at?: unknown }).expires_at : null;
    return typeof at === "number" && at * 1000 - Date.now() < EXPIRY_MARGIN_MS;
  } catch {
    return false;
  }
}

/**
 * 令牌现在不可能刷新：明知离线（`navigator.onLine === false`），且存着的令牌已过期或在 auth-js 的 90 秒余量内。
 * 这时 auth-js 的 `getSession()`/`signOut()` 和需要令牌的请求都会卡在刷新的退避重试里约 25 秒。
 * 退出（不调 auth-js）和“放弃”（不等同步这一轮，`SyncEngine.stop({ wait: false })`）用同一个判断。
 */
export function refreshImpossible(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false && storedSessionExpiring();
}

/** 存储里那份会话属于谁（读不出时 null）。 */
function storedUserId(): string | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    const id = raw ? (JSON.parse(raw) as { user?: { id?: unknown } }).user?.id : null;
    return typeof id === "string" ? id : null;
  } catch {
    return null;
  }
}

/** 直接删掉存储里的会话。删不掉时由调用方按“没能退出”处理。 */
function removeStoredSession(): void {
  try {
    localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // 存储不可写：上面再检查一次，还在就返回失败。
  }
}

/** 检查登录页能不能打开时最多等多久。 */
export const LOGIN_CHECK_MS = 5000;

/**
 * 登录页现在能不能打开（PO 验收 8、Designer 2026-12-23）：退出之后要整页转到 `/login`，可是没有
 * Service Worker（A12），断网时那一跳只会落到浏览器自己的“无法访问”页。`online` 事件只说明网卡连上了，
 * 不说明服务器到得了，所以真的去请求一次 `/login`：`response.ok` 才算能打开；`navigator.onLine` 为
 * false、请求失败、超时（约 5 秒）、非 2xx 都算打不开。不带 cookie（`credentials: "omit"`），不走缓存。
 */
export async function loginReachable(
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = LOGIN_CHECK_MS,
  /**
   * true：不看 `navigator.onLine`，一定真的请求一次（“去登录”按钮、定时检查；QA ③：`onLine` 可能误报
   * 离线，服务器其实到得了）。false（默认）：`onLine` 为 false 时直接算打不开。
   */
  ignoreOnLine = false,
): Promise<boolean> {
  if (!ignoreOnLine && typeof navigator !== "undefined" && navigator.onLine === false) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl("/login", {
      method: "GET",
      cache: "no-store",
      credentials: "omit",
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

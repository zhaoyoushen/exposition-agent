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
 * 最后登录的账号 `last_session_user`，以及已删除的内容清单和提醒标记（`clearAccountRecords`）。主动退出就是“这台手机不再给这个人用”，这些不该留给下一个人；
 * 被动的登录过期不删（还是同一个人，重新登录后要接着用）。删不掉（存储坏了）不影响退出。
 */
import { clearAccountRecords, deleteMeta, getMeta } from "./local-queue/store";
import { getSupabase } from "./supabase";

/** 手机上按账号存的小数据的键（外壳、录音前说明、登录页“登录已过期”横幅用）。 */
export const LAST_SESSION_KEY = "last_session_user";
export const shellSnapshotKey = (userId: string) => `shell:${userId}`;
export const noticeSeenKey = (userId: string) => `notice_seen:${userId}`;

async function forgetAccount(userId: string): Promise<void> {
  const keys = [shellSnapshotKey(userId), noticeSeenKey(userId)];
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

/** 通知服务器的那次请求根本没有回应（不是 HTTP 错误）：auth-js 的 `AuthRetryableFetchError`（status 0）或 fetch 抛出。 */
function isNoResponse(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: string; status?: number };
  return e.name === "AuthRetryableFetchError" || e.status === 0 || error instanceof TypeError;
}

/**
 * 退出，并说明这时是不是离线（PO 验收 8；QA EA-QA-21 第 3 次中期）：`offline` 只用不花额外等待的信号——
 * `navigator.onLine === false`，或通知服务器的退出请求没有任何回应。不为此再去请求登录页：在线退出要和
 * 以前一样立刻转到登录页，登录页慢时多请求一次会让退出慢一倍。
 */
export async function signOutWithStatus(): Promise<{ failure: string | null; offline: boolean }> {
  const auth = getSupabase().auth;
  const before = await auth.getSession().catch(() => ({ data: { session: null } }));
  const userId = before.data.session?.user.id ?? null;
  let noResponse = false;
  try {
    const result = await auth.signOut({ scope: "local" });
    noResponse = isNoResponse(result?.error);
  } catch (error) {
    // 网络层的异常：下面按本机会话是否还在判断。
    noResponse = isNoResponse(error);
  }
  const offline = noResponse || (typeof navigator !== "undefined" && navigator.onLine === false);
  const { data } = await auth.getSession().catch(() => ({ data: { session: null } }));
  if (data.session) return { failure: "没能退出，请再试一次。", offline };
  if (userId) await forgetAccount(userId).catch(() => undefined);
  return { failure: null, offline };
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
): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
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

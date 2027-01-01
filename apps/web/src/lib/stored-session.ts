/**
 * 直接读浏览器存储里的那份登录（auth-js 用 `AUTH_STORAGE_KEY` 存的），不经过 auth-js。
 *
 * 为什么需要：令牌过期又连不上时，auth-js 的 `getSession()` 回答“没有登录”，可是登录（带着刷新令牌）还在
 * 存储里，只是这时换不了新的。“没有登录”和“登录还没恢复”只有看存储才分得开（EA-M1A-04）。
 * 只读公开的存储键，不碰 auth-js 的私有字段。读不了存储、内容读不懂时都按“没有”。
 */

/** 登录在 localStorage 里的键（固定名字）。改成固定名字之后，测试栈上已登录的人要重新登录一次。 */
export const AUTH_STORAGE_KEY = "ea-auth-session";

/** auth-js 认为需要先换新的余量（`EXPIRY_MARGIN_MS`，2.116.0 是 3 × 30 秒）。 */
const EXPIRY_MARGIN_MS = 90_000;

function read(): { expires_at?: unknown; user?: { id?: unknown; email?: unknown } | null } | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** 存储里有没有登录（内容读不懂也算有：还有东西要删）。 */
export function hasStoredSession(): boolean {
  try {
    return localStorage.getItem(AUTH_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
}

/** 存储里那份登录属于谁（没有或读不出时 null）。 */
export function storedUserId(): string | null {
  const id = read()?.user?.id;
  return typeof id === "string" ? id : null;
}

/** 那份登录的邮箱（“我的”页显示）；没有时是空串。 */
export function storedUserEmail(): string {
  const email = read()?.user?.email;
  return typeof email === "string" ? email : "";
}

/** 访问令牌在 `margin` 毫秒内过期（或已经过期）；默认用 auth-js 的余量，这时它要先换新的才能用。 */
export function storedSessionExpiring(margin: number = EXPIRY_MARGIN_MS): boolean {
  const at = read()?.expires_at;
  return typeof at === "number" && at * 1000 - Date.now() < margin;
}

/**
 * 令牌现在不可能刷新：明知离线（`navigator.onLine === false`），且存着的令牌已过期或在 auth-js 的 90 秒余量内。
 * 这时 auth-js 的 `getSession()`/`signOut()` 和需要令牌的请求都会卡在刷新的退避重试里约 25 秒。
 * 退出（不调 auth-js）和“放弃”（不等同步这一轮，`SyncEngine.stop({ wait: false })`）用同一个判断。
 */
export function refreshImpossible(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false && storedSessionExpiring();
}

/** 直接删掉存储里的登录。删不掉时由调用方再用 `hasStoredSession` 检查。 */
export function removeStoredSession(): void {
  try {
    localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // 存储不可写。
  }
}

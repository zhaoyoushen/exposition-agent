/**
 * 这个页面自己收到过“登录被明确拒绝”（EA-M1A-04，架构师审草案第 3、4 点）。
 *
 * 为什么不看 auth-js 的 `SIGNED_OUT`：它被拒绝以后会向同一浏览器的别的标签页广播，和用户主动退出分不开。
 * 只有自己收到拒绝的那一页才留住正在打的字，所以在收到回答的地方记下来：
 * - 换新登录被拒绝：`authFetch`（`supabase.ts`）调 `noteRefreshRefused`，`AuthProvider` 收到随后的
 *   `SIGNED_OUT` 时用 `takeRefreshRefusal` 取走；
 * - 业务接口回 401：`auth-expired` 事件，`AuthProvider` 直接处理。
 *
 * 两种都由 `AuthProvider` 调 `setLoginRefused(true)`。从这时起到重新登录为止，`apiRequest` 什么都不发。
 *
 * 都是模块变量：每个标签页一份，不存下来，刷新就没有了。这个文件不导入任何模块。
 */
let refreshRefused = false;
let refused = false;

/** 换新登录被明确拒绝，auth-js 接下来会删掉登录。 */
export function noteRefreshRefused(): void {
  refreshRefused = true;
}

/** 取走上面的记录（只能取到一次）。 */
export function takeRefreshRefusal(): boolean {
  const noted = refreshRefused;
  refreshRefused = false;
  return noted;
}

export function setLoginRefused(value: boolean): void {
  refused = value;
}

/** 登录在这一页上被明确拒绝了，还没有重新登录。 */
export function loginRefused(): boolean {
  return refused;
}

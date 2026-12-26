/**
 * 应用启动时把地址里的登录凭证去掉（EA-SEC-06，架构师 2026-12-25）。
 *
 * 我们自己的邮件只有验证码，但是管理员仍能从 Supabase 控制台发找回密码、邀请或 magic link 邮件。
 * 那些链接会带着能用的 access_token、refresh_token 回到 Site URL 指向的任何一页，所以每个路由启动时
 * 都要清，不能只靠 /auth/callback 和 /reset-password。
 *
 * 去掉的东西不用来登录；片段里有 access_token 时，尽力让服务器结束那个会话。
 */
import { resolveSupabaseUrl } from "./supabase";

/** 片段里出现任何一个就整段去掉。/join 的邀请令牌（#t=…）不在其中，原样留着。 */
const FRAGMENT_KEYS = ["access_token", "refresh_token", "error_code", "error_description"];
const QUERY_CREDENTIALS = ["code", "token", "token_hash"];
const QUERY_ERRORS = ["error", "error_code", "error_description"];

type Part = { raw: string; key: string; value: string };

/** 拆成一段一段，保留原文：没去掉的参数一个字节都不改。 */
function parts(text: string): Part[] {
  return text
    .replace(/^[?#]/, "")
    .split("&")
    .filter(Boolean)
    .map((raw) => {
      const [key = "", value = ""] = [...new URLSearchParams(raw)][0] ?? [];
      return { raw, key, value };
    });
}

/** 去掉凭证后的查询串和片段；没有要去掉的东西时返回 null。 */
export function withoutCredentials(address: {
  search: string;
  hash: string;
}): { search: string; hash: string; accessToken: string | null } | null {
  const fragment = parts(address.hash);
  const dropFragment = fragment.some(({ key }) => FRAGMENT_KEYS.includes(key));
  const query = parts(address.search);
  // 只有 error 一个参数时不动它：它可能是别的页面自己的参数。
  const authError = query.some(({ key }) => key === "error_code" || key === "error_description");
  const kept = query.filter(
    ({ key }) => !QUERY_CREDENTIALS.includes(key) && !(authError && QUERY_ERRORS.includes(key)),
  );
  if (!dropFragment && kept.length === query.length) return null;
  return {
    search: kept.length ? `?${kept.map(({ raw }) => raw).join("&")}` : "",
    hash: dropFragment ? "" : address.hash,
    accessToken: fragment.find(({ key }) => key === "access_token")?.value || null,
  };
}

let oldLink = false;

/** 这次整页加载是不是从带凭证的旧链接来的。只在内存里，刷新就没有了。 */
export function arrivedWithOldLink(): boolean {
  return oldLink;
}

/** 重新输对了验证码：同一次加载里接着打开设置新密码页，不能再当成旧链接。 */
export function forgetOldLink(): void {
  oldLink = false;
}

/** 启动时调用一次。同步清地址；结束会话的请求不等结果。 */
export function stripAddressCredentials(): void {
  const clean = withoutCredentials(window.location);
  if (!clean) return;
  window.history.replaceState(
    window.history.state,
    "",
    `${window.location.pathname}${clean.search}${clean.hash}`,
  );
  oldLink = true;
  if (clean.accessToken) endSession(clean.accessToken);
}

/**
 * 尽力而为：令牌过期或没有网络时会失败，不提示（架构师接受）。`scope=local` 只结束这个令牌所在的会话。
 * 不经过 supabase-js：那样要先把这个会话装进客户端，等于用它登录。
 */
function endSession(accessToken: string): void {
  const url = resolveSupabaseUrl(process.env.NEXT_PUBLIC_SUPABASE_URL, window.location.origin);
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return;
  void fetch(`${url}/auth/v1/logout?scope=local`, {
    method: "POST",
    headers: { apikey: key, Authorization: `Bearer ${accessToken}` },
    keepalive: true,
  }).catch(() => {});
}

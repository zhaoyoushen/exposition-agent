/** 浏览器只持有可公开的项目 key。用户权限由 Auth + Python + 数据库 RLS 决定。 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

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

let client: SupabaseClient | undefined;
export function getSupabase(): SupabaseClient {
  const url = resolveSupabaseUrl(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    typeof window === "undefined" ? undefined : window.location.origin,
  );
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new Error("本地认证服务尚未配置，请先完成开发环境初始化。");
  client ??= createClient(url, key, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  return client;
}

export function authMessage(message: string): string {
  if (message.includes("Invalid login")) return "邮箱或密码不正确。";
  if (message.includes("Email not confirmed")) return "请先打开验证邮件确认邮箱。";
  if (/rate|security purposes/i.test(message)) return "操作较频繁，请稍后重试。";
  if (/already registered/i.test(message)) return "此邮箱已注册，请直接登录。";
  return "操作未完成，请检查输入和认证服务后重试。";
}

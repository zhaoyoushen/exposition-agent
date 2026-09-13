/** 浏览器只持有可公开的项目 key。用户权限由 Auth + Python + 数据库 RLS 决定。 */
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

let client: SupabaseClient | undefined;
export function getSupabase(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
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

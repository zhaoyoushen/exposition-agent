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
 */
import { getSupabase } from "./supabase";

export async function signOutThisDevice(): Promise<string | null> {
  const auth = getSupabase().auth;
  try {
    await auth.signOut({ scope: "local" });
  } catch {
    // 网络层的异常：下面按本机会话是否还在判断。
  }
  const { data } = await auth.getSession().catch(() => ({ data: { session: null } }));
  return data.session ? "没能退出，请再试一次。" : null;
}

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
 * 最后登录的账号 `last_session_user`。主动退出就是“这台手机不再给这个人用”，这些不该留给下一个人；
 * 被动的登录过期不删（还是同一个人，重新登录后要接着用）。删不掉（存储坏了）不影响退出。
 */
import { deleteMeta, getMeta } from "./local-queue/store";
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
}

export async function signOutThisDevice(): Promise<string | null> {
  const auth = getSupabase().auth;
  const before = await auth.getSession().catch(() => ({ data: { session: null } }));
  const userId = before.data.session?.user.id ?? null;
  try {
    await auth.signOut({ scope: "local" });
  } catch {
    // 网络层的异常：下面按本机会话是否还在判断。
  }
  const { data } = await auth.getSession().catch(() => ({ data: { session: null } }));
  if (data.session) return "没能退出，请再试一次。";
  if (userId) await forgetAccount(userId).catch(() => undefined);
  return null;
}

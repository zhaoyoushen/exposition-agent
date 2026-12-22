/**
 * EA-03 团队接口：成员列表、邀请链接、改角色、移除、接受邀请（ADR 0014 第 7、8 节）。
 *
 * 能做什么一律看接口返回的能力位（can_*），前端不自己推算权限（docs/ux/states.md）。
 * 邀请令牌只在生成时返回一次；链接把令牌放在 `#t=` 片段里，浏览器不会把片段发给服务器。
 */
import { ApiError, apiRequest, resetMembership } from "./api-client";

export type Member = {
  user_id: string;
  display_name: string;
  role: "admin" | "member";
  is_me: boolean;
  customer_count: number;
  can_promote: boolean;
  can_demote: boolean;
  can_remove: boolean;
};

export type MemberList = { can_manage: boolean; admin_count: number; items: Member[] };
export type InviteStatus = { active: boolean; expires_at: string | null };
export type CreatedInvite = { token: string; expires_at: string };

export const listMembers = () => apiRequest("/team/members") as Promise<MemberList>;
export const inviteStatus = () => apiRequest("/team/invite") as Promise<InviteStatus>;
export const createInvite = () =>
  apiRequest("/team/invite", { method: "POST" }) as Promise<CreatedInvite>;
export const revokeInvite = () => apiRequest("/team/invite", { method: "DELETE" });

export const setRole = (userId: string, role: Member["role"]) =>
  apiRequest(`/team/members/${userId}`, {
    method: "PATCH",
    body: JSON.stringify({ role }),
  }) as Promise<MemberList>;

export const removeMember = (userId: string) =>
  apiRequest(`/team/members/${userId}`, { method: "DELETE" }) as Promise<{
    removed_user_id: string;
    transferred_notes: number;
  }>;

/** 邀请链接：令牌放在片段里（不进服务器日志和 Referer）。 */
export function inviteLink(origin: string, token: string): string {
  return `${origin}/join#t=${encodeURIComponent(token)}`;
}

/**
 * 从完整链接、`#t=...` 片段或裸令牌中取出令牌；取不到时返回 null。
 * “重新粘贴邀请链接”入口用它，粘贴什么格式都能接受。
 */
export function tokenFromText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const hash = trimmed.includes("#") ? trimmed.slice(trimmed.indexOf("#") + 1) : trimmed;
  const fromHash = new URLSearchParams(hash).get("t");
  const token = fromHash ?? (/^[A-Za-z0-9_-]{16,128}$/.test(trimmed) ? trimmed : null);
  return token ? decodeURIComponent(token) : null;
}

/** 接受邀请的结果，对应 docs/ux/states.md 第 8 节的 /join 状态（14-03、14-04、14-05）。 */
export type JoinResult =
  | { kind: "joined"; teamName: string }
  | { kind: "invalid" }
  | { kind: "has_customer_data"; teamName: string }
  | { kind: "has_other_members"; teamName: string }
  | { kind: "failed"; message: string };

// “没加入成功”页的正文（标题已说明什么没成功）；4xx 业务错误改用后端说明。
const NETWORK_FAILURE = "网络断了或服务器暂时出错，请再试一次。";

export async function acceptInvite(token: string): Promise<JoinResult> {
  try {
    const body = (await apiRequest("/invites/accept", {
      method: "POST",
      body: JSON.stringify({ token }),
    })) as { team_name: string };
    // 团队变了，epoch 也变了：清掉缓存，下一次写请求重新取 /me。
    resetMembership();
    return { kind: "joined", teamName: body.team_name };
  } catch (error) {
    if (!(error instanceof ApiError)) return { kind: "failed", message: NETWORK_FAILURE };
    const teamName = typeof error.details?.team_name === "string" ? error.details.team_name : "";
    // 粘贴的内容太短或太长（422）也按“链接用不了”处理，和过期、作废不区分。
    if (error.code === "INVITE_INVALID" || error.code === "VALIDATION_ERROR")
      return { kind: "invalid" };
    if (error.code === "HAS_CUSTOMER_DATA") return { kind: "has_customer_data", teamName };
    if (error.code === "HAS_OTHER_MEMBERS") return { kind: "has_other_members", teamName };
    return {
      kind: "failed",
      message: error.status >= 500 || error.status === 0 ? NETWORK_FAILURE : error.message,
    };
  }
}

/** 有效期显示为 MM-DD（样稿 14-01、14-02）；按浏览器本地时区。 */
export function shortDate(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

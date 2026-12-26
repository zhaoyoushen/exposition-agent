/**
 * EA-03 团队接口：成员列表、邀请链接、改角色、移除、接受邀请（ADR 0014 第 7、8 节）。
 *
 * 能做什么一律看接口返回的能力位（can_*），前端不自己推算权限（docs/ux/states.md）。
 * 邀请令牌只在生成时返回一次；链接把令牌放在 `#t=` 片段里，浏览器不会把片段发给服务器。
 */
import { ApiError, apiRequest, resetMembership } from "./api-client";
import { FAILURE_TEXT, type FailureReason } from "./failure-text";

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

/** 读取类失败的原因句只有一份（`failure-text.ts`）；这里转出，保留 EA-03b 的导入路径。 */
export { FAILURE_TEXT, type FailureReason } from "./failure-text";

/**
 * 主按钮是“重新确认”时的原因句（Designer 2026-12-22，PR #31 验收）：没有回应、超时时
 * 让用户“重新确认”而不是“再试一次”，和按钮一致；5xx 照通用文案。
 * 查询结果读不懂时也用 5xx 那一句，不用“请刷新页面”（Designer 2026-12-25）：这些页面上有还没存下的
 * 修改，刷新就丢了。读取失败（按钮是“重新读取”“再试一次”）仍用 `FAILURE_TEXT.unreadable`。
 */
export const RECHECK_TEXT: Record<FailureReason, string> = {
  network: "连接不上，请检查网络后重新确认。",
  timeout: "连接超时，请重新确认。",
  server: FAILURE_TEXT.server,
  unreadable: FAILURE_TEXT.server,
};

export function failureReason(error: unknown): FailureReason {
  if (!(error instanceof ApiError)) return "unreadable";
  if (error.code === "TIMEOUT") return "timeout";
  if (error.status === 0) return "network";
  return "server";
}

/** 核对和接受都可能得到的业务拒绝（链接失效、两种 409），沿用现有页面 14-04、14-05。 */
export type InviteRejection =
  | { kind: "invalid" }
  | { kind: "has_customer_data"; teamName: string }
  | { kind: "has_other_members"; teamName: string };

/** POST /invites/preview 的结果（EA-03b，states.md §8.1）。 */
export type InviteCheck =
  | { kind: "can_join"; teamName: string; deletesCurrentTeam: boolean }
  | { kind: "already_member"; teamName: string }
  | InviteRejection
  /** rateLimited：服务器回了 429。只有 15-06 用它换标题和正文；`reason` 不变，接受后的核对照旧。 */
  | { kind: "unclear"; reason: FailureReason; rateLimited?: boolean };

/** POST /invites/accept 的结果。unclear：没有回应、超时或任何 5xx，可能已经加入，要先重新核对。 */
export type AcceptOutcome =
  | { kind: "joined"; teamName: string }
  | InviteRejection
  | { kind: "unclear"; reason: FailureReason };

/** 把业务错误码翻成拒绝页；不是业务拒绝时返回 null。 */
function rejection(error: unknown): InviteRejection | null {
  if (!(error instanceof ApiError)) return null;
  const teamName = typeof error.details?.team_name === "string" ? error.details.team_name : "";
  // 粘贴的内容太短或太长（422）也按“链接用不了”处理，和过期、作废不区分。
  if (error.code === "INVITE_INVALID" || error.code === "VALIDATION_ERROR")
    return { kind: "invalid" };
  if (error.code === "HAS_CUSTOMER_DATA") return { kind: "has_customer_data", teamName };
  if (error.code === "HAS_OTHER_MEMBERS") return { kind: "has_other_members", teamName };
  return null;
}

function tokenBody(token: string): RequestInit {
  // 令牌只走请求体（不进地址、查询串和日志），也不加“已确认”之类的参数（架构师约束 3）。
  return { method: "POST", body: JSON.stringify({ token }) };
}

/**
 * 接受前的核对：不改任何数据，可以随时重试。/join 打开时只调用它（前端不自动接受）。
 * 返回内容不符合约定（例如被代理换成了别的页面）按 unreadable 处理，不当成可以加入。
 */
export async function previewInvite(token: string): Promise<InviteCheck> {
  try {
    const body = (await apiRequest("/invites/preview", tokenBody(token))) as Record<
      string,
      unknown
    > | null;
    const teamName = typeof body?.team_name === "string" ? body.team_name : null;
    if (teamName === null || typeof body?.deletes_current_team !== "boolean")
      return { kind: "unclear", reason: "unreadable" };
    if (body.status === "already_member") return { kind: "already_member", teamName };
    if (body.status === "can_join")
      return { kind: "can_join", teamName, deletesCurrentTeam: body.deletes_current_team };
    return { kind: "unclear", reason: "unreadable" };
  } catch (error) {
    const rejected = rejection(error);
    if (rejected) return rejected;
    const reason = failureReason(error);
    return error instanceof ApiError && error.status === 429
      ? { kind: "unclear", reason, rateLimited: true }
      : { kind: "unclear", reason };
  }
}

/**
 * 接受邀请：只在用户点“加入”后调用。200（joined 或 already_member）都显示加入成功；
 * 404 和两种 409 直接显示对应页面；其余（没有回应、超时、任何 5xx、其他意外状态）都算结果
 * 不明确：请求可能已经成功，只是回应没传回来，所以由调用方先重新核对（架构师第 16 条）。
 */
export async function acceptInvite(token: string): Promise<AcceptOutcome> {
  try {
    const body = (await apiRequest("/invites/accept", tokenBody(token))) as {
      team_name?: unknown;
    } | null;
    // 团队变了，epoch 也变了：清掉缓存，下一次写请求重新取 /me。
    resetMembership();
    const teamName = typeof body?.team_name === "string" ? body.team_name : "";
    return { kind: "joined", teamName };
  } catch (error) {
    return rejection(error) ?? { kind: "unclear", reason: failureReason(error) };
  }
}

/** 有效期显示为 MM-DD（样稿 14-01、14-02）；按浏览器本地时区。 */
export function shortDate(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * 团队设置（GET/PATCH /team，Q5；EA-20 公司背景与术语页）。`can_edit` 由服务器按角色给出，
 * 前端只照着决定显示编辑界面还是只读视图。三个文字字段服务器存的是去掉首尾空白后的值。
 */
export type TeamSettings = {
  id: string;
  name: string;
  company_name: string;
  company_background: string;
  product_glossary: string;
  updated_at: string;
  can_edit: boolean;
};

export type TeamSettingsField = "company_name" | "company_background" | "product_glossary";

export const getTeamSettings = () => apiRequest("/team") as Promise<TeamSettings>;

/**
 * 保存团队设置：只带改过的字段（缺省的字段服务器不改，另一位管理员刚改的内容不会被旧值覆盖）。
 * `requestId` 是 EA-22 提交编号（回执种类 team_update）：重试复用，结果不明确时按它查询 /sync/receipts。
 */
export const updateTeamSettings = (
  changes: Partial<Record<TeamSettingsField, string>>,
  requestId: string,
) =>
  apiRequest("/team", {
    method: "PATCH",
    body: JSON.stringify({ ...changes, request_id: requestId }),
  }) as Promise<TeamSettings>;

/**
 * “我现在在哪个团队”的 id（D4 结果不明确后的判断，QA EA-QA-19 F1，架构师 2026-12-23 的规则）：
 * - `in`：读到当前团队的 id；
 * - `none`：服务器明确说没有有效团队（403 TEAM_REQUIRED / TEAM_MEMBERSHIP_REVOKED），“没有团队”也是一个答案；
 * - `failed`：没有回应、超时、5xx 或读不懂，什么也不能断定。
 * 比较的是 id 不是名字：名字不唯一，自己的团队和 A 同名时按名字会误判“已加入”。
 * 只读、不会建任何东西：GET /team 不经过 /me（/me 会给没有团队的人自动建个人团队）。
 */
export type CurrentTeam =
  { kind: "in"; id: string } | { kind: "none" } | { kind: "failed"; reason: FailureReason };

export async function readCurrentTeam(): Promise<CurrentTeam> {
  try {
    const body = (await apiRequest("/team")) as { id?: unknown } | null;
    return typeof body?.id === "string"
      ? { kind: "in", id: body.id }
      : { kind: "failed", reason: "unreadable" };
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) return { kind: "none" };
    return { kind: "failed", reason: failureReason(error) };
  }
}

"use client";

import Link from "next/link";
import { TeamView, type TeamActions, type TeamSheet } from "@/components/team/team-view";
import type { InviteStatus, MemberList } from "@/lib/team-api";

const expires = "2027-03-19T09:00:00Z";
const admin = (overrides = {}) => ({
  user_id: "u1",
  display_name: "陈一",
  role: "admin" as const,
  is_me: true,
  customer_count: 4,
  can_promote: false,
  can_demote: false,
  can_remove: false,
  ...overrides,
});
const people = [
  { user_id: "u2", display_name: "王小雨", customer_count: 11 },
  { user_id: "u3", display_name: "李强", customer_count: 23 },
  // 长且不断行的邮箱前缀：检查面板标题折行、“关闭”不被挤出屏幕。
  { user_id: "u4", display_name: "nordwind.trade.fair.sales.team.member", customer_count: 0 },
  // 被移除确认正文里的长邮箱显示名（Designer N2）。
  {
    user_id: "u5",
    display_name: "averyveryverylongunbrokenmailbox.name@nordwind-trade-example.test",
    customer_count: 7,
  },
];

function list(canManage: boolean): MemberList {
  return {
    can_manage: canManage,
    admin_count: 1,
    items: [
      admin({ is_me: canManage }),
      ...people.map((p) => ({
        ...p,
        role: "member" as const,
        is_me: !canManage && p.user_id === "u2",
        can_promote: canManage,
        can_demote: false,
        can_remove: canManage,
      })),
    ],
  };
}

// 预览里的操作只模拟等待，不改数据。
const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 600));
const actions: TeamActions = {
  createInvite: async () => {
    await wait();
    return {
      link: "https://app.example.com/join#t=Q2x4bF9yZWFsX3Rva2VuX2V4YW1wbGVfb25seQ",
      expires_at: expires,
    };
  },
  revokeInvite: wait,
  setRole: wait,
  remove: wait,
  refreshInvite: async () => ({ active: true, expires_at: expires }),
  refreshMembers: async () => list(true),
  notify: () => undefined,
};

type PreviewTeamState = {
  manage: boolean;
  invite: InviteStatus;
  sheet?: TeamSheet;
  busy?: string;
  error?: string;
  errorBody?: string;
  failed?: string;
  unclear?: string;
  /** 管理员看自己的详情（“降为成员”可用）。 */
  selfDemotable?: boolean;
  /** 自己的显示名很长（“（我）”不能跟着名字被省略）。 */
  longOwnName?: boolean;
};

const teamStates: Record<string, PreviewTeamState> = {
  "team-list": { manage: true, invite: { active: true, expires_at: expires } },
  "team-invite-first": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "invite" },
  },
  "team-invite-created": {
    manage: true,
    invite: { active: true, expires_at: expires },
    sheet: {
      kind: "created",
      link: "https://app.example.com/join#t=Q2x4bF9yZWFsX3Rva2VuX2V4YW1wbGVfb25seQ",
      expires_at: expires,
    },
  },
  "team-invite-active": {
    manage: true,
    invite: { active: true, expires_at: expires },
    sheet: { kind: "invite" },
  },
  "team-member-detail": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "member", userId: "u3" },
  },
  "team-last-admin": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "member", userId: "u1" },
  },
  "team-confirm-remove": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-remove", userId: "u3" },
  },
  "team-remove-busy": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-remove", userId: "u3" },
    busy: "remove",
  },
  "team-remove-failed": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-remove", userId: "u3" },
    error: "没移除成功，请再试一次。",
    failed: "remove",
  },
  "team-role-failed": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "member", userId: "u3" },
    error: "没改成功，请再试一次。",
    failed: "role",
  },
  "team-invite-create-failed": {
    manage: true,
    invite: { active: true, expires_at: expires },
    sheet: { kind: "invite" },
    error: "没生成成功，请再试一次。",
    failed: "create",
  },
  "team-invite-revoke-failed": {
    manage: true,
    invite: { active: true, expires_at: expires },
    sheet: { kind: "invite" },
    error: "没作废成功，请再试一次。",
    failed: "revoke",
  },
  "team-remove-long-name": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-remove", userId: "u5" },
  },
  "team-long-name": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "member", userId: "u4" },
  },
  "team-member-readonly": { manage: false, invite: { active: false, expires_at: null } },
  // EA-03b：二次确认（14-11、14-12、14-13）和移除结果不明确（14-09、14-10）。
  "team-confirm-revoke": {
    manage: true,
    invite: { active: true, expires_at: expires },
    sheet: { kind: "confirm-revoke" },
  },
  "team-confirm-new-link": {
    manage: true,
    invite: { active: true, expires_at: expires },
    sheet: { kind: "confirm-new-link" },
  },
  "team-self-detail": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "member", userId: "u1" },
    selfDemotable: true,
  },
  "team-confirm-demote-self": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-demote-self", userId: "u1" },
    selfDemotable: true,
  },
  "team-remove-verifying": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-remove", userId: "u3" },
    busy: "remove",
  },
  // Designer R1：明确的拒绝（4xx）只显示原因，按钮不改字。
  "team-revoke-rejected": {
    manage: true,
    invite: { active: true, expires_at: expires },
    sheet: { kind: "confirm-revoke" },
    error: "现在不能作废这个链接。",
  },
  "team-remove-rejected": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-remove", userId: "u3" },
    error: "团队至少要有一位管理员",
  },
  "team-role-unclear": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "member", userId: "u3" },
    error: "没能确认角色是否改成功",
    errorBody: "连接超时，请重新确认。",
    unclear: "role",
  },
  "team-long-own-name": {
    manage: true,
    invite: { active: false, expires_at: null },
    longOwnName: true,
  },
  "team-remove-unclear": {
    manage: true,
    invite: { active: false, expires_at: null },
    sheet: { kind: "confirm-remove", userId: "u3" },
    error: "没能确认是否移除成功",
    errorBody: "连接不上，请检查网络后重新确认。",
    unclear: "remove",
  },
};

export const PREVIEW_STATES = Object.keys(teamStates);

export function TeamPreview({ state }: { state: string }) {
  const preview = teamStates[state];
  if (preview) {
    const members = list(preview.manage);
    if (preview.longOwnName)
      members.items = members.items.map((m) =>
        m.user_id === "u1"
          ? { ...m, display_name: "chen.yi.nordwind.trade.fair.sales.team.lead@example.test" }
          : m,
      );
    if (preview.selfDemotable) {
      // 团队里有两位管理员：自己可以降级（14-13 的前提）。
      members.admin_count = 2;
      members.items = members.items.map((m) =>
        m.user_id === "u1"
          ? { ...m, can_demote: true }
          : m.user_id === "u2"
            ? { ...m, role: "admin" as const, can_promote: false, can_demote: true }
            : m,
      );
    }
    return (
      <TeamView
        key={state}
        members={members}
        invite={preview.invite}
        actions={actions}
        initialSheet={preview.sheet}
        initialBusy={preview.busy ?? null}
        initialError={preview.error}
        initialErrorBody={preview.errorBody}
        initialFailed={preview.failed ?? null}
        initialUnclear={preview.unclear ?? null}
      />
    );
  }
  return (
    <main className="mx-auto grid max-w-xl gap-2 bg-paper p-4 font-sans">
      <h1 className="m-0 text-title font-bold">EA-03 团队界面预览</h1>
      <p className="m-0">
        /join 的状态在 <Link href="/dev/join">/dev/join</Link>。
      </p>
      <ul className="m-0 grid gap-1 p-0 pl-5">
        {PREVIEW_STATES.map((name) => (
          <li key={name}>
            <Link href={`/dev/team?state=${name}`}>{name}</Link>
          </li>
        ))}
      </ul>
    </main>
  );
}

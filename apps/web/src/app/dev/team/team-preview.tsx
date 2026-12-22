"use client";

import Link from "next/link";
import { JoinView, type JoinViewState } from "@/components/team/join-view";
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
};

type PreviewTeamState = {
  manage: boolean;
  invite: InviteStatus;
  sheet?: TeamSheet;
  busy?: string;
  error?: string;
  failed?: string;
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
};

const joinStates: Record<string, JoinViewState> = {
  "join-signed-out": { kind: "signed-out" },
  "join-joining": { kind: "joining" },
  "join-joined": { kind: "joined", teamName: "Nordwind 外贸" },
  "join-invalid": { kind: "invalid" },
  "join-no-token": { kind: "no-token" },
  "join-has-customer-data": { kind: "has_customer_data", teamName: "Nordwind 外贸" },
  "join-has-other-members": { kind: "has_other_members", teamName: "Nordwind 外贸" },
  "join-failed": { kind: "failed", message: "网络断了或服务器暂时出错，请再试一次。" },
};

export const PREVIEW_STATES = [...Object.keys(teamStates), ...Object.keys(joinStates)];

export function TeamPreview({ state }: { state: string }) {
  if (state in joinStates)
    return <JoinView state={joinStates[state]} onPaste={wait} onRetry={() => undefined} />;
  const team = teamStates[state];
  if (team)
    return (
      <TeamView
        key={state}
        members={list(team.manage)}
        invite={team.invite}
        actions={actions}
        initialSheet={team.sheet}
        initialBusy={team.busy ?? null}
        initialError={team.error}
        initialFailed={team.failed ?? null}
      />
    );
  return (
    <main className="mx-auto grid max-w-xl gap-2 bg-paper p-4 font-sans">
      <h1 className="m-0 text-title font-bold">EA-03 团队界面预览</h1>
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

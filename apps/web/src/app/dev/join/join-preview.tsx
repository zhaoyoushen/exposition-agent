"use client";

import Link from "next/link";
import { JoinView, type JoinViewState } from "@/components/team/join-view";

/*
 * EA-03b /join 状态预览：真实的 JoinView + 假数据，不连后端。
 * 放在路由组外面（和 /join 一样），未登录状态带公开页页眉页脚、已登录状态带返回条，
 * 截图就是用户实际看到的页面框。
 */
const team = "Nordwind 外贸";
const longTeam =
  "Nordwind Trade Fair Sales 华东区域外贸销售与展会拓展团队（汉诺威 · 法兰克福 · 杜塞尔多夫）";
const confirm = (extra: Partial<Extract<JoinViewState, { kind: "confirm" }>> = {}) =>
  ({
    kind: "confirm",
    teamName: team,
    deletesCurrentTeam: true,
    phase: "idle",
    ...extra,
  }) as JoinViewState;

/** /join 的状态（EA-03b，样稿 15-*；括号里是样稿编号）。 */
const joinStates: Record<string, JoinViewState> = {
  "join-opening": { kind: "opening" },
  "join-signed-out": { kind: "signed-out" }, // 15-14
  "join-awaiting-email": { kind: "awaiting-email", email: "lena.vogt@example.com" }, // 15-15
  "join-awaiting-unconfirmed": {
    kind: "awaiting-email",
    email: "lena.vogt@example.com",
    banner: { kind: "unconfirmed" },
  }, // 15-16
  "join-awaiting-rejected": {
    kind: "awaiting-email",
    email: "lena.vogt@example.com",
    banner: { kind: "rejected" },
  },
  "join-awaiting-busy": { kind: "awaiting-email", email: "lena.vogt@example.com", busy: true },
  "join-checking": { kind: "checking" }, // 15-01
  "join-check-failed": { kind: "check-failed", reason: "network" }, // 15-06
  "join-check-failed-server": { kind: "check-failed", reason: "server" }, // 15-06
  "join-check-failed-rate-limited": { kind: "check-failed", reason: "server", rateLimited: true }, // 15-06
  "join-confirm": confirm(), // 15-02
  "join-confirm-two": confirm({ deletesCurrentTeam: false }), // 15-03
  "join-confirm-long": confirm({ teamName: longTeam }), // 15-04
  "join-joining": confirm({ phase: "joining" }), // 15-05
  "join-rechecking": confirm({ phase: "rechecking" }),
  "join-not-joined": confirm({ banner: { kind: "not-joined" } }),
  "join-unclear": confirm({ banner: { kind: "unclear", reason: "network" } }), // 15-07
  "join-already-member": { kind: "already_member", teamName: team }, // 15-08
  "join-joined": { kind: "joined", teamName: team }, // 14-03
  "join-invalid": { kind: "invalid" }, // 14-04
  "join-no-token": { kind: "no-token" }, // 15-17
  "join-has-customer-data": { kind: "has_customer_data", teamName: team }, // 14-05
  "join-has-other-members": { kind: "has_other_members", teamName: team },
  "join-switch-account": confirm(), // 15-18（打开换账号面板）
  // Designer R2：很长的邮箱接在“当前账号：”后面折行，最多两行。
  "join-long-email-confirm": confirm(),
  "join-long-email-unclear": confirm({ banner: { kind: "unclear", reason: "network" } }),
  "join-long-email-already-member": { kind: "already_member", teamName: team },
  "join-unclear-timeout": confirm({ banner: { kind: "unclear", reason: "timeout" } }),
};

const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 600));

export const JOIN_PREVIEW_STATES = Object.keys(joinStates);

export function JoinPreview({ state }: { state: string }) {
  if (state in joinStates)
    return (
      <JoinView
        key={state}
        state={joinStates[state]}
        accountEmail={
          state.startsWith("join-long-email")
            ? "averyveryverylongunbrokenmailbox.name.for.testing@nordwind-trade-example-company.test"
            : "lena.vogt@example.com"
        }
        initialSwitchOpen={state === "join-switch-account"}
        onPaste={wait}
        onSwitchAccount={wait}
      />
    );
  return (
    <main className="mx-auto grid max-w-xl gap-2 bg-paper p-4 font-sans">
      <h1 className="m-0 text-title font-bold">EA-03b /join 状态预览</h1>
      <ul className="m-0 grid gap-1 p-0 pl-5">
        {JOIN_PREVIEW_STATES.map((name) => (
          <li key={name}>
            <Link href={`/dev/join?state=${name}`}>{name}</Link>
          </li>
        ))}
      </ul>
    </main>
  );
}

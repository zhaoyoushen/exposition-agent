"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/auth-provider";
import {
  createInvite,
  FAILURE_TEXT,
  failureReason,
  inviteLink,
  inviteStatus,
  listMembers,
  removeMember,
  revokeInvite,
  setRole,
  type InviteStatus,
  type MemberList,
} from "@/lib/team-api";
import { TeamView } from "./team-view";

/**
 * /team：加载成员列表（任何成员）和邀请状态（只有管理员能读），把接口调用注入 TeamView。
 * 每次变更后重新读取列表，能力位（can_*）以服务端最新结果为准。
 */
export function TeamPage() {
  const router = useRouter();
  const { session, loading } = useAuth();
  const [members, setMembers] = useState<MemberList | null>(null);
  const [invite, setInvite] = useState<InviteStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    try {
      const list = await listMembers();
      setMembers(list);
      setInvite(list.can_manage ? await inviteStatus() : null);
      setLoadError("");
    } catch (error) {
      setLoadError(FAILURE_TEXT[failureReason(error)]);
    }
  }, []);

  useEffect(() => {
    if (loading) return;
    if (!session) router.replace("/login?next=/team");
    // 在 effect 里发起首次读取是本项目页面的既有写法（见 workspace.tsx）。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    else void load();
  }, [loading, session, router, load]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  return (
    <TeamView
      members={members}
      invite={invite}
      loadError={loadError}
      onReload={() => void load()}
      notice={notice}
      actions={{
        createInvite: async () => {
          const created = await createInvite();
          setInvite({ active: true, expires_at: created.expires_at });
          return {
            link: inviteLink(window.location.origin, created.token),
            expires_at: created.expires_at,
          };
        },
        revokeInvite: async () => {
          await revokeInvite();
          setInvite({ active: false, expires_at: null });
          setNotice("邀请链接已作废。");
        },
        setRole: async (member, role) => {
          setMembers(await setRole(member.user_id, role));
          setNotice(role === "admin" ? "已升为管理员。" : "已降为成员。");
        },
        remove: async (member) => {
          await removeMember(member.user_id);
          setNotice(`已移除 ${member.display_name}。`);
          await load();
        },
        // 结果不明确时用来判断的刷新：失败时抛错（由面板显示“没能确认是否 X 成功”），
        // 不改页面上的读取失败状态。
        refreshInvite: async () => {
          const status = await inviteStatus();
          setInvite(status);
          return status;
        },
        refreshMembers: async () => {
          const list = await listMembers();
          setMembers(list);
          return list;
        },
        notify: setNotice,
      }}
    />
  );
}

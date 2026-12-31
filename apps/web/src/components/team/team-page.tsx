"use client";

import { useCallback, useEffect, useRef, useState } from "react";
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
import { setMark, tipInviteDoneKey } from "@/lib/onboarding";
import { useOnForeground } from "@/lib/use-on-foreground";
import { TeamView, type StaleList } from "./team-view";

/**
 * /team：加载成员列表（任何成员）和邀请状态（只有管理员能读），把接口调用注入 TeamView。
 * 每次变更后重新读取列表，能力位（can_*）以服务端最新结果为准。
 *
 * 列表已经显示过之后的重新读取（移除后、回到前台时、点“重新读取”）失败，不把整页换成出错块：
 * 页面上的列表还在，只是可能不是最新的，显示黄色横幅“成员列表可能不是最新的”和“重新读取”
 * （D5，EA-20 第 13 条，Designer 2026-12-23）。“重新读取”只读列表，不重发任何修改请求。
 */
export function TeamPage() {
  const router = useRouter();
  const { session, loading } = useAuth();
  const userId = session?.user.id;
  const [members, setMembers] = useState<MemberList | null>(null);
  const [invite, setInvite] = useState<InviteStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [stale, setStale] = useState<StaleList | null>(null);
  // 列表是否已经显示过：决定读取失败时整页出错（首次）还是黄色横幅（之后）。
  const shown = useRef(false);

  const load = useCallback(async () => {
    try {
      const list = await listMembers();
      setMembers(list);
      shown.current = true;
      setStale(null);
      setInvite(list.can_manage ? await inviteStatus() : null);
      setLoadError("");
    } catch (error) {
      if (shown.current) setStale({ reloading: false });
      else setLoadError(FAILURE_TEXT[failureReason(error)]);
    }
  }, []);

  // 横幅上的“重新读取”：失败时横幅留着，加一行原因（按通用原因句）。
  const reloadStale = useCallback(async () => {
    setStale({ reloading: true });
    try {
      const list = await listMembers();
      setMembers(list);
      setStale(null);
      setInvite(list.can_manage ? await inviteStatus().catch(() => null) : null);
    } catch (error) {
      setStale({ reloading: false, reason: failureReason(error) });
    }
  }, []);

  // 回到前台时重新读取（EA-20 第 6、13 条）：别的管理员可能刚移除了人或改了角色。
  useOnForeground(() => {
    if (shown.current) void load();
  });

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
      stale={stale}
      onReloadStale={() => void reloadStale()}
      actions={{
        createInvite: async () => {
          const created = await createInvite();
          // 在这台手机上生成过邀请链接：首页“邀请同事一起记”提示卡不再出现（EA-21）。
          if (userId) void setMark(tipInviteDoneKey(userId));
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
        listStale: () => setStale({ reloading: false }),
      }}
    />
  );
}

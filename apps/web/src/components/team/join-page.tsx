"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useAuth } from "@/components/auth-provider";
import { acceptInvite, tokenFromText, type JoinResult } from "@/lib/team-api";
import { JoinView, type JoinViewState } from "./join-view";

/** 注册跳转期间暂存令牌的键；用完立即清除（ADR 0014 第 8 节）。 */
export const PENDING_INVITE_KEY = "pending-invite-token";

/**
 * /join：读取链接 `#t=` 片段里的令牌 → 存进 sessionStorage 并从地址栏去掉 →
 * 未登录时引导登录/注册（不显示团队名）→ 登录后自动接受邀请并显示结果。
 *
 * 为什么登录后自动接受、不先显示“确认加入 X”：接口只有“接受”一个入口，ADR 不增加预览接口；
 * 唯一可能被丢弃的是“没有其他成员、也没有客户和记录”的个人团队，不会丢数据。
 * 确认邮件在另一个浏览器打开时 sessionStorage 里没有令牌，页面提供“粘贴邀请链接”入口。
 */
export function JoinPage() {
  const { session, loading } = useAuth();
  // undefined：还没读过地址栏和 sessionStorage；null：没有令牌。
  const [token, setToken] = useState<string | null | undefined>(undefined);
  // 接受邀请的结果；null 表示还没有结果（正在加入）。
  const [result, setResult] = useState<JoinResult | null>(null);
  const started = useRef<string | null>(null);

  useEffect(() => {
    const fromHash = tokenFromText(window.location.hash);
    if (fromHash) {
      sessionStorage.setItem(PENDING_INVITE_KEY, fromHash);
      // 片段里的令牌不留在地址栏和浏览历史里。
      window.history.replaceState(null, "", window.location.pathname);
    }
    // 地址栏和 sessionStorage 只能在浏览器里读，服务端渲染时没有，所以放在挂载后的 effect 里。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setToken(fromHash ?? sessionStorage.getItem(PENDING_INVITE_KEY));
  }, []);

  const join = useCallback(async (value: string) => {
    started.current = value;
    const outcome = await acceptInvite(value);
    // 网络失败保留令牌以便重试；其余结果都是最终结果，令牌用完即清。
    if (outcome.kind !== "failed") sessionStorage.removeItem(PENDING_INVITE_KEY);
    setResult(outcome);
  }, []);

  useEffect(() => {
    if (loading || !session || !token || started.current === token) return;
    void join(token);
  }, [loading, session, token, join]);

  const state: JoinViewState =
    loading || token === undefined
      ? { kind: "joining" }
      : !session
        ? { kind: "signed-out" }
        : (result ?? (token ? { kind: "joining" } : { kind: "no-token" }));

  return (
    <JoinView
      state={state}
      onRetry={() => {
        if (!token) return;
        setResult(null);
        void join(token);
      }}
      onPaste={async (text) => {
        const value = tokenFromText(text);
        if (!value) {
          setResult({ kind: "invalid" });
          return;
        }
        setResult(null);
        setToken(value);
        await join(value);
      }}
    />
  );
}

"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { clearRecoveryMark } from "@/lib/email-code";
import { getSupabase } from "@/lib/supabase";

const AuthContext = createContext<{
  session: Session | null;
  loading: boolean;
  error: string | null;
}>({ session: null, loading: true, error: null });

/** 会话恢复只控制界面；后端仍对每次业务请求独立验证身份。 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState({
    session: null as Session | null,
    loading: true,
    error: null as string | null,
  });
  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    async function init() {
      try {
        const auth = getSupabase().auth;
        const { data } = auth.onAuthStateChange((event, session) => {
          // 任何方式的退出（主动、登录过期、别的标签页）都收回“可以设置新密码”（EA-SEC-06）。
          if (event === "SIGNED_OUT") clearRecoveryMark();
          if (active) setState({ session, loading: false, error: null });
        });
        unsubscribe = () => data.subscription.unsubscribe();
        const result = await auth.getSession();
        if (active && result.error)
          setState({ session: null, loading: false, error: "会话恢复失败，请重新登录。" });
      } catch (error) {
        if (active)
          setState({
            session: null,
            loading: false,
            error: error instanceof Error ? error.message : "认证服务不可用。",
          });
      }
    }
    void init();
    // 登录过期（被动退出）：只退出登录，**不清**手机上没上传的内容和已删除清单（EA-08 验收 13）；
    // 记下标记，登录页显示“登录已过期”和本机还有几条（states.md 通用规则“登录过期”）。
    const expired = () => {
      try {
        sessionStorage.setItem("auth_expired", "1");
      } catch {
        // 无痕模式等写不了 sessionStorage：只是少一条横幅。
      }
      void getSupabase().auth.signOut({ scope: "local" });
    };
    window.addEventListener("auth-expired", expired);
    return () => {
      active = false;
      unsubscribe?.();
      window.removeEventListener("auth-expired", expired);
    };
  }, []);
  return <AuthContext.Provider value={state}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  return useContext(AuthContext);
}

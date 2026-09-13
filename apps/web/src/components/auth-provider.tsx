"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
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
        const { data } = auth.onAuthStateChange((_event, session) => {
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
    const expired = () => {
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

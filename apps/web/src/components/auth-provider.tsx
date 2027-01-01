"use client";

import { createContext, useContext, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { clearRecoveryMark } from "@/lib/email-code";
import { loginRefused, setLoginRefused, takeRefreshRefusal } from "@/lib/login-refusal";
import {
  AUTH_STORAGE_KEY,
  hasStoredSession,
  refreshImpossible,
  removeStoredSession,
  storedSessionExpiring,
  storedUserId,
} from "@/lib/stored-session";
import { getSupabase } from "@/lib/supabase";

export type AuthState = {
  session: Session | null;
  loading: boolean;
  error: string | null;
  /**
   * 本机账号（ADR 0020）：手机上存着登录，令牌过期了，换新的还没有结果。值是那份登录的账号；
   * `session` 这时是 null，绝不假装已经登录。只用来打开这个账号存在手机上的内容。
   */
  localUserId: string | null;
  /**
   * 这一页自己收到了对登录的明确拒绝，值是当时的账号，直到重新登录。外壳据此决定：正在用的页面先留着，
   * 其余马上去登录页（架构师审草案第 2 到 4 点）。
   */
  refusedUserId: string | null;
};

const SIGNED_OUT: AuthState = {
  session: null,
  loading: false,
  error: null,
  localUserId: null,
  refusedUserId: null,
};
const LOADING: AuthState = { ...SIGNED_OUT, loading: true };

/** 打开时令牌已过期：最多等这么久，换不到新的就用本机账号打开（草案 2.2）。 */
const LOCAL_ACCOUNT_AFTER_MS = 3_000;

const AuthContext = createContext<AuthState>(LOADING);

/** 登录页据此显示“登录已过期，请重新登录”和本机还有几条（states.md 通用规则“登录过期”）。 */
function markExpired(): void {
  try {
    sessionStorage.setItem("auth_expired", "1");
  } catch {
    // 无痕模式等写不了 sessionStorage：只是少一条横幅。
  }
}

/**
 * 会话恢复只控制界面；后端仍对每次业务请求独立验证身份。
 *
 * 除了“已登录”和“没有登录”，还有两种中间状态（见 `AuthState`）：
 * - 本机账号：只在打开页面、令牌已过期时进入。离开：换到新登录（原地变成已登录）、被明确拒绝、
 *   别的标签页退出或换了账号。没有时限：换多久都没有结果也不会被当成没有登录；
 * - 被拒绝：业务接口 401，或换新登录被认证服务明确拒绝。登录已经删掉，只是页面可能还留着。
 *
 * 被动退出都**不清**手机上没上传的内容和已删除清单（EA-08 验收 13）。
 */
export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState(LOADING);
  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    let localTimer: number | undefined;
    /** 业务接口 401 之后正在退出：这期间 auth-js 换到的新登录马上就会被删，不理它。 */
    let signingOut = false;
    // 事件一个接一个来，要按最新的状态判断，不能等 React 渲染。
    let current = LOADING;
    const show = (next: AuthState) => {
      current = next;
      if (active) setState(next);
    };

    const signedIn = (session: Session) => {
      takeRefreshRefusal();
      setLoginRefused(false);
      show({ ...SIGNED_OUT, session });
    };
    const refused = () => {
      markExpired();
      setLoginRefused(true);
      const user = current.session?.user.id ?? current.localUserId ?? current.refusedUserId;
      show({ ...SIGNED_OUT, refusedUserId: user });
    };
    const openLocalAccount = () => {
      const id = storedUserId();
      if (current.loading && id) show({ ...SIGNED_OUT, localUserId: id });
    };
    /** 存储里有登录，只是令牌过期了：auth-js 这时也说“没有会话”，和真的没有登录不同。 */
    const notRenewedYet = () => hasStoredSession() && storedSessionExpiring();

    async function init() {
      try {
        const auth = getSupabase().auth;
        const { data } = auth.onAuthStateChange((event, session) => {
          // 任何方式的退出（主动、登录过期、别的标签页）都收回“可以设置新密码”（EA-SEC-06）。
          if (event === "SIGNED_OUT") {
            clearRecoveryMark();
            if (signingOut) return; // `expired` 收尾
            // 这个事件分不清是谁退出的；只有这一页自己收到过拒绝才算“被拒绝”。
            if (takeRefreshRefusal() || loginRefused()) refused();
            else show(SIGNED_OUT);
          } else if (session) {
            if (!signingOut) signedIn(session);
          } else if (notRenewedYet()) openLocalAccount();
          else if (!current.refusedUserId) show(SIGNED_OUT);
        });
        unsubscribe = () => data.subscription.unsubscribe();
        const result = await auth.getSession();
        if (!result.error) return;
        if (notRenewedYet()) openLocalAccount();
        // 存储里已经没有登录：被明确拒绝，上面的事件处理过了。
        else if (hasStoredSession()) show({ ...SIGNED_OUT, error: "会话恢复失败，请重新登录。" });
      } catch (error) {
        show({
          ...SIGNED_OUT,
          error: error instanceof Error ? error.message : "认证服务不可用。",
        });
      }
    }
    if (notRenewedYet()) {
      if (refreshImpossible()) openLocalAccount();
      else localTimer = window.setTimeout(openLocalAccount, LOCAL_ACCOUNT_AFTER_MS);
    }
    void init();

    /** 读存储里现在的登录（别的标签页刚写的）。 */
    const readStored = () =>
      void getSupabase()
        .auth.getSession()
        .then(({ data }) => {
          if (data.session) signedIn(data.session);
          else if (current.loading) show(SIGNED_OUT);
        });

    // 业务接口 401。退出要先通知服务器，最多约 5 秒；这期间页面照旧，但业务请求已经停了（`loginRefused`）。
    const expired = () => {
      if (signingOut) return;
      signingOut = true;
      markExpired();
      setLoginRefused(true);
      const user = current.session?.user.id ?? current.refusedUserId;
      show({ ...current, refusedUserId: user });
      void getSupabase()
        .auth.signOut({ scope: "local" })
        .catch(() => undefined)
        .then(() => {
          // 令牌过期又换不了新的时 auth-js 什么都不删。留着的话，登录页会当作已登录又送回来。
          // 这几秒里别的标签页登录了另一个账号：那份不能删。
          const stored = storedUserId();
          if (stored === user) removeStoredSession();
          signingOut = false;
          if (stored && stored !== user) {
            show(LOADING);
            readStored();
          } else if (current.loading)
            show(SIGNED_OUT); // 已经因为换了账号离开（`checkStored`）
          else refused();
        });
    };
    window.addEventListener("auth-expired", expired);

    /**
     * 本机账号或被拒绝时，存储里的登录被别的标签页改了。平常由 auth-js 的跨标签页广播通知；这两种状态下
     * 内存里没有登录可比，广播也可能没收到（页面在后台被冻结），所以直接看存储。
     */
    const checkStored = () => {
      const mine = current.localUserId ?? current.refusedUserId;
      if (!mine) return;
      const stored = storedUserId();
      if (signingOut) {
        // 换成了别的账号：不等退出完成，这一页的内容先离开；新的登录等退出完成再读。
        if (stored && stored !== mine) show(LOADING);
        return;
      }
      if (current.session) return;
      if (!stored) {
        if (current.localUserId) show(SIGNED_OUT);
        return;
      }
      if (stored === mine && storedSessionExpiring()) return;
      // 换成了别的账号：先让这一页的内容离开，再读新的登录。
      if (stored !== mine) show(LOADING);
      readStored();
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === AUTH_STORAGE_KEY) checkStored();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") checkStored();
    };
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      window.clearTimeout(localTimer);
      unsubscribe?.();
      window.removeEventListener("auth-expired", expired);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  return <AuthContext.Provider value={state}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  return useContext(AuthContext);
}

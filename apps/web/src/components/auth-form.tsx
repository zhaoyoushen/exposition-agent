"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { getSupabase, authMessage } from "@/lib/supabase";
import { useAuth } from "./auth-provider";

type Mode = "login" | "register" | "forgot" | "reset" | "callback";
const titles = {
  login: "欢迎回来",
  register: "创建你的账号",
  forgot: "找回密码",
  reset: "设置新密码",
  callback: "确认你的邮箱",
};

/**
 * 登录后回到哪里：只接受已知的站内已登录路径（白名单正则），避免登录链接形成开放跳转；
 * 其他情况进入记录首页（backlog EA-16：已登录用户直接到记录首页）。
 * 旧的 /exhibitions/... 仍接受：它们会设好当前展会再跳到新地址，旧书签登录后也能用。
 * /join（接受邀请，EA-03）和 /team（团队成员）也在白名单里：邀请链接登录或注册后要回到 /join 继续加入。
 */
const NEXT_PATH =
  /^\/(?:record|inbox|leads(?:\/[0-9a-f-]+)?|me(?:\/exhibitions(?:\/(?:new|[0-9a-f-]+))?)?|exhibitions(?:\/[0-9a-f-]+(?:\/notes)?)?|join|team)$/;

export function safeNext(next: string | null): string {
  return next && NEXT_PATH.test(next) ? next : "/record";
}

export function AuthForm({ mode }: { mode: Mode }) {
  const router = useRouter();
  const { session, loading, error: configError } = useAuth();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (session && (mode === "login" || mode === "callback")) {
      const next = new URLSearchParams(window.location.search).get("next");
      router.replace(safeNext(next));
    }
  }, [session, mode, router]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    setError("");
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    try {
      const auth = getSupabase().auth;
      if (mode === "login") {
        const result = await auth.signInWithPassword({ email, password });
        if (result.error) throw result.error;
      } else if (mode === "register") {
        // 从邀请页来注册时，确认邮件回到 /join 继续加入（令牌在本标签页的 sessionStorage 里）。
        const next = safeNext(new URLSearchParams(window.location.search).get("next"));
        const callback = next === "/record" ? "" : `?next=${encodeURIComponent(next)}`;
        const result = await auth.signUp({
          email,
          password,
          options: { emailRedirectTo: `${window.location.origin}/auth/callback${callback}` },
        });
        if (result.error) throw result.error;
        if (result.data.session) router.replace(next);
        else setMessage("验证邮件已发送，请打开邮件中的链接完成注册。");
      } else if (mode === "forgot") {
        const result = await auth.resetPasswordForEmail(email, {
          redirectTo: `${window.location.origin}/reset-password`,
        });
        if (result.error) throw result.error;
        setMessage("如果该邮箱已注册，你将收到密码重置邮件。");
      } else if (mode === "reset") {
        const result = await auth.updateUser({ password });
        if (result.error) throw result.error;
        await auth.signOut({ scope: "local" });
        setMessage("密码已更新，请使用新密码登录。");
      }
    } catch (err) {
      setError(authMessage(err instanceof Error ? err.message : ""));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-main">
      <section className="panel auth-card">
        <p className="eyebrow">展会线索助手</p>
        <h1>{titles[mode]}</h1>
        <p className="fine-print">在手机与电脑之间，继续你的展会记录。</p>
        {(configError || error) && (
          <p role="alert" className="error-message">
            {configError || error}
          </p>
        )}
        {message && (
          <p role="status" className="notice">
            {message}
          </p>
        )}
        {mode === "callback" ? (
          <p>
            {loading || session ? "正在确认并进入工作区…" : "链接无效或已过期，请重新注册或登录。"}
          </p>
        ) : mode === "reset" && !loading && !session ? (
          <p>
            请从有效的密码重置邮件进入此页面。<Link href="/forgot-password">重新发送邮件</Link>
          </p>
        ) : (
          <form onSubmit={submit} className="form-stack">
            {mode !== "reset" && (
              <label>
                邮箱
                <input name="email" type="email" autoComplete="email" required maxLength={254} />
              </label>
            )}
            {mode !== "forgot" && (
              <label>
                {mode === "reset" ? "新密码" : "密码"}
                <input
                  name="password"
                  type="password"
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                  required
                  minLength={8}
                  maxLength={128}
                />
              </label>
            )}
            <button className="button primary" disabled={busy || loading || !!configError}>
              {busy
                ? "处理中…"
                : mode === "login"
                  ? "登录"
                  : mode === "register"
                    ? "注册"
                    : mode === "forgot"
                      ? "发送重置邮件"
                      : "更新密码"}
            </button>
          </form>
        )}
        <nav className="auth-links">
          <Link href="/login">登录</Link>
          <Link href="/register">注册账号</Link>
          <Link href="/forgot-password">忘记密码</Link>
        </nav>
      </section>
    </main>
  );
}

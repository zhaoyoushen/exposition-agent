"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { holdSignup, takePrefillEmail } from "@/lib/pending-signup";
import { getSupabase, authMessage } from "@/lib/supabase";
import { excessChars } from "@/lib/text-limits";
import { useAuth } from "./auth-provider";
import { FieldError } from "./ui/field";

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
 * /me/company（公司背景与术语，EA-20）、/join（接受邀请，EA-03）和 /team（团队成员）也在白名单里：邀请链接登录或注册后要回到 /join 继续加入。
 */
const NEXT_PATH =
  /^\/(?:record|inbox|leads(?:\/[0-9a-f-]+)?|me(?:\/company|\/exhibitions(?:\/(?:new|[0-9a-f-]+))?)?|exhibitions(?:\/[0-9a-f-]+(?:\/notes)?)?|join|team)$/;

export function safeNext(next: string | null): string {
  return next && NEXT_PATH.test(next) ? next : "/record";
}

type AuthField = "email" | "password";
type AuthErrors = Partial<Record<AuthField, string>>;
const EMAIL_MAX = 254;
const PASSWORD_MAX = 128;
const PASSWORD_MIN = 8;

/**
 * 登录、注册、找回密码、设置新密码的前端校验（EA-20 第 8 条，tokens.md §6“表单校验”）：
 * 不用浏览器原生的英文气泡，说清要填什么。登录不检查密码最短长度（旧账号可能更短，由服务器判断）；
 * 注册和设置新密码要求至少 8 个字符。邮箱先去首尾空白；密码不去（空格也是密码的一部分）。
 */
export function validateAuth(mode: Mode, values: Record<AuthField, string>): AuthErrors {
  const errors: AuthErrors = {};
  if (mode !== "reset") {
    const email = values.email.trim();
    if (!email) errors.email = "请填写邮箱";
    else if (excessChars(email, EMAIL_MAX))
      errors.email = `最多 ${EMAIL_MAX} 个字符，现在多了 ${excessChars(email, EMAIL_MAX)} 个。`;
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      errors.email = "请填写完整的邮箱地址，例如 name@example.com";
  }
  if (mode !== "forgot") {
    const password = values.password;
    const excess = excessChars(password, PASSWORD_MAX, false);
    if (!password) errors.password = mode === "reset" ? "请填写新密码" : "请填写密码";
    else if (excess) errors.password = `最多 ${PASSWORD_MAX} 个字符，现在多了 ${excess} 个。`;
    else if (mode !== "login" && [...password].length < PASSWORD_MIN)
      errors.password = `密码至少 ${PASSWORD_MIN} 个字符`;
  }
  return errors;
}

export function AuthForm({ mode }: { mode: Mode }) {
  const router = useRouter();
  const { session, loading, error: configError } = useAuth();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // 登录和注册互相切换时保留 next（第 23 条）：从邀请页来的，切换后登录仍回 /join。
  const [nextQuery, setNextQuery] = useState("");
  const emailRef = useRef<HTMLInputElement>(null);
  const [fieldErrors, setFieldErrors] = useState<AuthErrors>({});

  const readValues = (form: HTMLFormElement): Record<AuthField, string> => {
    const data = new FormData(form);
    return { email: String(data.get("email") ?? ""), password: String(data.get("password") ?? "") };
  };

  useEffect(() => {
    const next = new URLSearchParams(window.location.search).get("next");
    // 地址栏只能在浏览器里读；服务端渲染时链接先不带 next。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (next && safeNext(next) === next) setNextQuery(`?next=${encodeURIComponent(next)}`);
    // “邮箱填错了，重新注册”：邮箱预填（只在内存里带过来），密码不预填（第 25 条）。
    const prefill = mode === "register" ? takePrefillEmail() : null;
    if (prefill && emailRef.current) emailRef.current.value = prefill;
  }, [mode]);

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
    // 第一次提交时校验全部字段，焦点落到第一个出错的字段，不发请求（tokens.md §6）。
    const found = validateAuth(mode, readValues(event.currentTarget));
    setFieldErrors(found);
    const first = (["email", "password"] as const).find((key) => found[key]);
    if (first) {
      event.currentTarget.querySelector<HTMLInputElement>(`[name="${first}"]`)?.focus();
      setBusy(false);
      return;
    }
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const password = String(form.get("password") ?? "");
    try {
      const auth = getSupabase().auth;
      if (mode === "login") {
        const result = await auth.signInWithPassword({ email, password });
        if (result.error) throw result.error;
        sessionStorage.removeItem("auth_expired");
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
        else if (next === "/join") {
          // 从邀请页来注册、需要确认邮箱（EA-03b 第 21、25 条）：不在注册页显示提示，
          // 用应用内导航（不重载）回到 /join 显示等待页 15-15。刚填的邮箱和密码只放进
          // 内存里的持有处，之后“我已确认，登录”用它们登录；不写任何浏览器存储和地址。
          holdSignup({ email, password });
          router.push("/join");
        } else setMessage("验证邮件已发送，请打开邮件中的链接完成注册。");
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
          // 出错时只显示错误，不同时显示“正在确认…”（EA-20 第 9 条）。
          configError || error ? null : (
            <p>
              {loading || session
                ? "正在确认并进入工作区…"
                : "链接无效或已过期，请重新注册或登录。"}
            </p>
          )
        ) : mode === "reset" && !loading && !session ? (
          <p>
            请从有效的密码重置邮件进入此页面。<Link href="/forgot-password">重新发送邮件</Link>
          </p>
        ) : (
          <form
            onSubmit={submit}
            noValidate
            className="form-stack"
            // 出错说明出现之后，输入时按当前内容重新校验这个字段（改对了马上去掉）；
            // 失去焦点时不动它，免得说明在点按钮的那一下消失、按钮跟着移动（tokens.md §6“时机”）。
            onInput={(event) => {
              const name = (event.target as HTMLInputElement).name as AuthField;
              if (!fieldErrors[name]) return;
              const next = validateAuth(mode, readValues(event.currentTarget))[name];
              setFieldErrors((old) => ({ ...old, [name]: next }));
            }}
          >
            {mode !== "reset" && (
              <div className="grid gap-1.5">
                <label>
                  邮箱
                  <input
                    ref={emailRef}
                    name="email"
                    type="email"
                    autoComplete="email"
                    aria-invalid={fieldErrors.email ? true : undefined}
                    aria-describedby={fieldErrors.email ? "auth-email-error" : undefined}
                    className="aria-invalid:border-2 aria-invalid:border-alert"
                  />
                </label>
                {fieldErrors.email ? (
                  <FieldError id="auth-email-error">{fieldErrors.email}</FieldError>
                ) : null}
              </div>
            )}
            {mode !== "forgot" && (
              <div className="grid gap-1.5">
                <label>
                  {mode === "reset" ? "新密码" : "密码"}
                  <input
                    name="password"
                    type="password"
                    autoComplete={mode === "login" ? "current-password" : "new-password"}
                    aria-invalid={fieldErrors.password ? true : undefined}
                    aria-describedby={fieldErrors.password ? "auth-password-error" : undefined}
                    className="aria-invalid:border-2 aria-invalid:border-alert"
                  />
                </label>
                {fieldErrors.password ? (
                  <FieldError id="auth-password-error">{fieldErrors.password}</FieldError>
                ) : null}
              </div>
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
        {/* 不链接到自己所在的页面：登录页不再出现“登录”，注册页不再出现“注册账号”（EA-20 第 10 条）。 */}
        <nav className="auth-links">
          {mode !== "login" ? <Link href={`/login${nextQuery}`}>登录</Link> : null}
          {mode !== "register" ? <Link href={`/register${nextQuery}`}>注册账号</Link> : null}
          <Link href="/forgot-password">忘记密码</Link>
        </nav>
      </section>
    </main>
  );
}

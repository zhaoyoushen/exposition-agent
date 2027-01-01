"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { classifyAuthError, recordSent, secondsUntilResend, sendCode } from "@/lib/email-code";
import type { FailureReason } from "@/lib/failure-text";
import { holdSignup, setPrefillEmail, takePrefillEmail } from "@/lib/pending-signup";
import { getSupabase, authMessage } from "@/lib/supabase";
import { excessChars } from "@/lib/text-limits";
import { CodeStep, SendFailedBanner } from "./auth/code-step";
import { useAuth } from "./auth-provider";
import { Banner, BannerAction } from "./ui/banner";
import { FieldError } from "./ui/field";

type Mode = "login" | "register";
const submitLabels = { login: "登录", register: "注册" };
const titles = { login: "欢迎回来", register: "创建你的账号" };

/**
 * 登录后回到哪里：只接受已知的站内已登录路径（白名单正则），避免登录链接形成开放跳转；
 * 其他情况进入记录首页（backlog EA-16：已登录用户直接到记录首页）。
 * 旧的 /exhibitions/... 仍接受：它们会设好当前展会再跳到新地址，旧书签登录后也能用。
 * 登录在这一页上被拒绝后要回到原来的页面（EA-M1A-04），所以核对文字和“我的”下面的页面都在。
 * /me/company（公司背景与术语，EA-20）、/join（接受邀请，EA-03）和 /team（团队成员）也在白名单里：邀请链接登录或注册后要回到 /join 继续加入。
 */
const NEXT_PATH =
  /^\/(?:record|inbox(?:\/review\/[0-9a-f-]+)?|leads(?:\/[0-9a-f-]+)?|me(?:\/company|\/sender|\/exhibitions(?:\/(?:new|[0-9a-f-]+))?)?|exhibitions(?:\/[0-9a-f-]+(?:\/notes)?)?|join|team)$/;

export function safeNext(next: string | null): string {
  return next && NEXT_PATH.test(next) ? next : "/record";
}

type AuthField = "email" | "password";
type AuthErrors = Partial<Record<AuthField, string>>;
const EMAIL_MAX = 254;
const PASSWORD_MAX = 128;
const PASSWORD_MIN = 8;

/**
 * 登录、注册、找回密码、设置新密码共用的前端校验（EA-20 第 8 条，tokens.md §6“表单校验”）：
 * 不用浏览器原生的英文气泡，说清要填什么。登录不检查密码最短长度（旧账号可能更短，由服务器判断）；
 * 注册和设置新密码要求至少 8 个字符。邮箱先去首尾空白；密码不去（空格也是密码的一部分）。
 */
export function validateAuth(
  mode: Mode | "forgot" | "reset",
  values: Record<AuthField, string>,
): AuthErrors {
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

/**
 * 登录和注册表单。邮箱需要确认时（EA-SEC-06），同一个地址上换成输入验证码那一步：
 * 刷新就回到表单，邮箱和密码只在内存里。从邀请页来的注册例外，回到 /join 显示验证码（见 submit）。
 * 找回密码、设置新密码、旧链接的说明页在 components/auth/。
 */
export function AuthForm({ mode }: { mode: Mode }) {
  const router = useRouter();
  const { session, localUserId, loading, error: configError } = useAuth();
  const [codeStep, setCodeStep] = useState<{
    email: string;
    password?: string;
    recent: boolean;
  } | null>(null);
  // 登录被拒绝、原因是邮箱还没确认（26-19）：记下当时提交的邮箱，“发送验证码”发给它。
  const [unconfirmed, setUnconfirmed] = useState<{ email: string; failed?: FailureReason } | null>(
    null,
  );
  // 从验证码那一步回来时保留的邮箱。
  const [keptEmail, setKeptEmail] = useState("");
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
    // 本机账号也算已登录：登录还在，只是现在换不到新的。
    if ((session || localUserId) && mode === "login") {
      sessionStorage.removeItem("auth_expired");
      const next = new URLSearchParams(window.location.search).get("next");
      router.replace(safeNext(next));
    }
  }, [session, localUserId, mode, router]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    setUnconfirmed(null);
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
        if (result.error?.code === "email_not_confirmed") {
          setUnconfirmed({ email });
          return;
        }
        if (result.error) throw result.error;
      } else {
        const next = safeNext(new URLSearchParams(window.location.search).get("next"));
        // 60 秒内给这个邮箱发过：不再请求，用刚才那封。密码以这次填的为准（验证通过后设，见 CodeStep）。
        const recent = secondsUntilResend("signup", email) > 0;
        if (!recent) {
          const result = await auth.signUp({ email, password });
          if (result.data.session) {
            router.replace(next);
            return;
          }
          // “两次发信隔得太近”说明邮箱注册过、还没确认：和发送成功一样，不显示出来。
          if (result.error && classifyAuthError(result.error).kind !== "too-soon")
            throw result.error;
          recordSent("signup", email);
        }
        if (next === "/join") {
          // 从邀请页来注册（EA-03b 第 21、25 条）：用应用内导航（不重载）回到 /join 输入验证码（15-15），
          // 邀请令牌还在这个标签页里。邮箱和密码只放进内存里的持有处，不写任何浏览器存储和地址。
          holdSignup({ email, password, ...(recent ? { recent } : {}) });
          router.push("/join");
        } else setCodeStep({ email, password, recent });
      }
    } catch (err) {
      setError(authMessage(err instanceof Error ? err.message : ""));
    } finally {
      setBusy(false);
    }
  }

  /** 26-19“发送验证码”：重新发一封并进入验证码那一步。 */
  async function sendToUnconfirmed(email: string) {
    if (busy) return;
    setBusy(true);
    const result = await sendCode("signup", email);
    setBusy(false);
    if (result.kind === "failed") setUnconfirmed({ email, failed: result.reason });
    else {
      setUnconfirmed(null);
      setCodeStep({ email, recent: result.kind === "recent" });
    }
  }

  if (codeStep) {
    const backToForm = () => {
      setKeptEmail(codeStep.email);
      setCodeStep(null);
    };
    return (
      <CodeStep
        kind="signup"
        email={codeStep.email}
        password={codeStep.password}
        recent={codeStep.recent}
        onDone={() =>
          router.replace(safeNext(new URLSearchParams(window.location.search).get("next")))
        }
        onChangeEmail={backToForm}
        onLogin={mode === "login" ? backToForm : () => router.push(`/login${nextQuery}`)}
      />
    );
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
        {unconfirmed ? (
          <div className="mt-4">
            {unconfirmed.failed ? (
              <SendFailedBanner
                reason={unconfirmed.failed}
                action={
                  <BannerAction onClick={() => void sendToUnconfirmed(unconfirmed.email)}>
                    发送验证码
                  </BannerAction>
                }
              />
            ) : (
              <Banner
                tone="warn"
                title="这个邮箱还没确认"
                action={
                  <BannerAction
                    aria-disabled={busy || undefined}
                    onClick={() => void sendToUnconfirmed(unconfirmed.email)}
                  >
                    发送验证码
                  </BannerAction>
                }
              >
                输入邮件里的验证码，就能完成注册。
              </Banner>
            )}
          </div>
        ) : null}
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
          <div className="grid gap-1.5">
            <label>
              邮箱
              <input
                ref={emailRef}
                name="email"
                type="email"
                autoComplete="email"
                defaultValue={keptEmail}
                aria-invalid={fieldErrors.email ? true : undefined}
                aria-describedby={fieldErrors.email ? "auth-email-error" : undefined}
                className="aria-invalid:border-2 aria-invalid:border-alert"
              />
            </label>
            {fieldErrors.email ? (
              <FieldError id="auth-email-error">{fieldErrors.email}</FieldError>
            ) : null}
          </div>
          <div className="grid gap-1.5">
            <label>
              密码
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
          <button className="button primary" disabled={busy || loading || !!configError}>
            {busy ? "处理中…" : submitLabels[mode]}
          </button>
        </form>
        {/* 不链接到自己所在的页面：登录页不再出现“登录”，注册页不再出现“注册账号”（EA-20 第 10 条）。 */}
        <nav className="auth-links">
          {mode !== "login" ? <Link href={`/login${nextQuery}`}>登录</Link> : null}
          {mode !== "register" ? <Link href={`/register${nextQuery}`}>注册账号</Link> : null}
          <Link
            href={`/forgot-password${nextQuery}`}
            onClick={() => setPrefillEmail(emailRef.current?.value.trim() ?? "")}
          >
            忘记密码
          </Link>
        </nav>
      </section>
    </main>
  );
}

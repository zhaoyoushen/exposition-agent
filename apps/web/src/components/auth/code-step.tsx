"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { cx, focusRing } from "@/components/ui/cx";
import { FieldError, inputClassName } from "@/components/ui/field";
import {
  classifyAuthError,
  secondsUntilResend,
  sendCode,
  setPassword,
  type CodeKind,
} from "@/lib/email-code";
import { FAILURE_TEXT, type FailureReason } from "@/lib/failure-text";
import { getSupabase } from "@/lib/supabase";
import { useDocumentTitle } from "@/lib/use-document-title";
import { AuthPage, authLabelClassName, lockedInputClassName } from "./auth-page";

const SHORT = "请填写邮件里的 6 位数字";
const WRONG = "验证码不对，或者已经过期。请核对最新一封邮件，或重新发送。";

type Notice =
  | { kind: "recent" | "resent" | "too-many" }
  | { kind: "verify-failed" | "send-failed"; reason: FailureReason };

export type CodeStepProps = {
  kind: CodeKind;
  email: string;
  /** 注册时用户刚填的密码（只在内存里）：验证通过后把密码设成它。从登录页过来时没有。 */
  password?: string;
  /** 进来时显示“刚发过一封”（这个浏览器 60 秒内给这个邮箱发过，这次没有再发）。 */
  recent?: boolean;
  /** 验证通过（注册时密码也处理完）：这个浏览器已经以 `userId` 登录。 */
  onDone: (userId: string) => void;
  /** “邮箱填错了，改一下”。 */
  onChangeEmail: () => void;
  /** “去登录”（只在注册确认时显示）。 */
  onLogin: () => void;
  /** 从提交验证码到 onDone 之间为 true：这时出现的登录状态是自己造成的，外层不要抢着跳转。 */
  onFinishing?: (finishing: boolean) => void;
};

/**
 * 输入验证码（样稿 26-05 至 26-13、26-20、26-23、15-15、15-16）。找回密码和注册确认共用。
 *
 * 注册时为什么还要设一次密码：没确认的邮箱再注册一次，认证服务不更新第一次的密码（只重新发信），
 * 不设的话“最后一次填的密码”登录不了，先用别人邮箱注册的人反而留着能用的密码。
 * 平常只注册一次时密码本来就一样，服务器回 same_password，按成功处理。
 *
 * 验证码不对和已过期，服务器的回答完全一样，所以只有一句说明。
 */
export function CodeStep({
  kind,
  email,
  password,
  recent = false,
  onDone,
  onChangeEmail,
  onLogin,
  onFinishing,
}: CodeStepProps) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState<Notice | null>(recent ? { kind: "recent" } : null);
  const [phase, setPhase] = useState<"idle" | "verifying" | "sending">("idle");
  // 验证通过、设密码没成功（26-23）：记住是谁，“再试一次”只重做设密码。
  const [unset, setUnset] = useState<{ userId: string; reason: FailureReason } | null>(null);
  const [setting, setSetting] = useState(false);
  const [wait, setWait] = useState(() => secondsUntilResend(kind, email));
  const [firstWait] = useState(wait);
  const input = useRef<HTMLInputElement>(null);
  // 加一就把焦点放回输入框并选中：输入框在请求期间是禁用的，要等重新启用之后才能聚焦。
  const [focusTick, setFocusTick] = useState(0);
  const errorId = useId();
  const hintId = useId();
  useDocumentTitle(unset ? "完成注册" : "输入验证码");

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusTick]);

  useEffect(() => {
    const timer = window.setInterval(() => setWait(secondsUntilResend(kind, email)), 1000);
    return () => window.clearInterval(timer);
  }, [kind, email]);

  async function finish(userId: string) {
    if (password !== undefined) {
      const result = await setPassword(userId, password);
      if (result.kind === "failed" || result.kind === "too-weak") {
        setUnset({ userId, reason: result.kind === "failed" ? result.reason : "server" });
        return;
      }
    }
    onDone(userId);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (phase !== "idle") return;
    setNotice(null);
    if (code.length !== 6) {
      setError(SHORT);
      setFocusTick((tick) => tick + 1);
      return;
    }
    setError("");
    setPhase("verifying");
    onFinishing?.(true);
    try {
      const { data, error: refused } = await getSupabase().auth.verifyOtp({
        email,
        token: code,
        type: kind,
      });
      if (refused) throw refused;
      if (!data.user || !data.session) throw new Error("no session");
      await finish(data.user.id);
    } catch (failure) {
      onFinishing?.(false);
      const result = classifyAuthError(failure);
      if (result.kind === "failed") setNotice({ kind: "verify-failed", reason: result.reason });
      else if (result.kind === "too-soon" || result.status === 429) setNotice({ kind: "too-many" });
      else {
        setError(WRONG);
        setFocusTick((tick) => tick + 1);
      }
    } finally {
      setPhase("idle");
    }
  }

  async function resend() {
    if (phase !== "idle") return;
    setPhase("sending");
    setNotice(null);
    const result = await sendCode(kind, email);
    if (result.kind === "failed") setNotice({ kind: "send-failed", reason: result.reason });
    else {
      setNotice({ kind: result.kind === "sent" ? "resent" : "recent" });
      setCode("");
      setError("");
      setFocusTick((tick) => tick + 1);
    }
    setWait(secondsUntilResend(kind, email));
    setPhase("idle");
  }

  if (unset)
    return (
      <AuthPage title="完成注册">
        <Banner tone="alert" title="邮箱已确认，密码还没设好">
          {FAILURE_TEXT[unset.reason]}没设好的话，下次登录要用“忘记密码”重新设。
        </Banner>
        <div className="mt-1 grid gap-2">
          <Button
            size="lg"
            block
            loading={setting}
            onClick={async () => {
              setSetting(true);
              await finish(unset.userId);
              setSetting(false);
            }}
          >
            {setting ? "正在设置…" : "再试一次"}
          </Button>
          <Button variant="ghost" block disabled={setting} onClick={() => onDone(unset.userId)}>
            先进入应用
          </Button>
        </div>
      </AuthPage>
    );

  const busy = phase !== "idle";
  const address = <strong className="text-ink [overflow-wrap:anywhere]">{email}</strong>;
  return (
    <AuthPage title="输入验证码">
      {kind === "recovery" ? (
        <p className="m-0">
          如果 {address} 注册过，你会收到一封带 6 位验证码的邮件。在别的设备上看邮件也可以。
        </p>
      ) : (
        <p className="m-0">
          请查看 {address} 的邮箱，输入邮件里的 6 位验证码，完成注册。在别的设备上看邮件也可以。
        </p>
      )}
      <CodeNotice notice={notice} wait={wait} firstWait={firstWait} />
      <form onSubmit={submit} noValidate className="grid gap-3">
        <div className="grid gap-1.5">
          <label className="grid gap-1.5">
            <span className={authLabelClassName}>验证码</span>
            <input
              ref={input}
              name="code"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              disabled={busy}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : hintId}
              className={cx(
                inputClassName,
                lockedInputClassName,
                "min-h-14 font-num text-[24px] tracking-[0.2em] tabular-nums",
              )}
              onChange={(event) => {
                // 粘贴来的空格、横线和全角数字都整理成 6 位半角数字。
                const next = event.target.value.normalize("NFKC").replace(/\D/g, "").slice(0, 6);
                setCode(next);
                // “不足 6 位”填够了才去掉；“不对或已过期”一改就去掉。
                if (error && (error !== SHORT || next.length === 6)) setError("");
              }}
            />
          </label>
          {error ? (
            <FieldError id={errorId}>{error}</FieldError>
          ) : (
            <p id={hintId} className="m-0 px-0.5 text-meta text-muted">
              10 分钟内有效。重新发送后，以最新一封为准。
            </p>
          )}
        </div>
        <div className="mt-1 grid gap-2">
          <Button
            type="submit"
            size="lg"
            block
            loading={phase === "verifying"}
            disabled={phase === "sending"}
          >
            {phase === "verifying" ? "正在验证" : "下一步"}
          </Button>
          <Button
            variant="secondary"
            block
            loading={phase === "sending"}
            disabled={phase === "verifying" || (phase === "idle" && wait > 0)}
            onClick={() => void resend()}
          >
            {phase === "sending" ? "正在发送" : wait > 0 ? `重新发送（${wait} 秒后）` : "重新发送"}
          </Button>
          <Button variant="ghost" block disabled={busy} onClick={onChangeEmail}>
            邮箱填错了，改一下
          </Button>
        </div>
      </form>
      <div className="grid gap-1 border-t border-line pt-3 text-[15px]">
        <strong className="font-semibold text-ink">没收到？</strong>
        <span>
          先看看垃圾邮件箱，再重新发送。
          {kind === "signup" ? "这个邮箱以前注册过的话，不会再收到邮件，请直接登录。" : null}
        </span>
        {kind === "signup" ? (
          <button
            type="button"
            disabled={busy}
            onClick={onLogin}
            className={cx(
              "inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-self-start rounded-sm bg-transparent",
              "text-body font-semibold text-booth-deep disabled:cursor-not-allowed disabled:text-muted",
              focusRing,
            )}
          >
            去登录
          </button>
        ) : null}
      </div>
    </AuthPage>
  );
}

/** 同一时间只有一条横幅。 */
function CodeNotice({
  notice,
  wait,
  firstWait,
}: {
  notice: Notice | null;
  wait: number;
  firstWait: number;
}) {
  switch (notice?.kind) {
    case "recent":
      return (
        <Banner
          tone="info"
          title={
            <span className="font-normal">
              刚发过一封，请用那封里的验证码。
              {wait > 0 ? (
                <>
                  {/* 每秒变的数字不给读屏，否则会一秒读一次；读屏只听到进来时的秒数。 */}
                  <span aria-hidden="true" className="font-num tabular-nums">
                    {wait}
                  </span>
                  <span className="sr-only">{firstWait}</span> 秒后可以重新发送。
                </>
              ) : (
                // 数到 0 只换字、不收起：横幅一消失，“重新发送”就会从手指下面跳走。
                "现在可以重新发送。"
              )}
            </span>
          }
        />
      );
    case "resent":
      return (
        <Banner
          tone="info"
          title={<span className="font-normal">已重新发送。请用最新一封里的验证码。</span>}
        />
      );
    case "too-many":
      return (
        <Banner tone="warn" title="试得太频繁了">
          请过几分钟再试。
        </Banner>
      );
    case "verify-failed":
      return (
        <Banner tone="alert" title="没能确认验证码">
          {FAILURE_TEXT[notice.reason]}
        </Banner>
      );
    case "send-failed":
      return <SendFailedBanner reason={notice.reason} />;
    default:
      return null;
  }
}

/** 26-04、26-13：没有回应时不能说“没发出去”，请求可能已经到了。 */
export function SendFailedBanner({
  reason,
  action,
}: {
  reason: FailureReason;
  action?: ReactNode;
}) {
  return (
    <Banner tone="alert" title="没能确认邮件有没有发出" action={action}>
      {FAILURE_TEXT[reason]}
    </Banner>
  );
}

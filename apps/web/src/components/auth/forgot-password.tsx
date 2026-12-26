"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { safeNext, validateAuth } from "@/components/auth-form";
import { useAuth } from "@/components/auth-provider";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { FieldError, inputClassName } from "@/components/ui/field";
import { forgetOldLink } from "@/lib/address-credentials";
import { markRecovered, sendCode } from "@/lib/email-code";
import type { FailureReason } from "@/lib/failure-text";
import { takePrefillEmail } from "@/lib/pending-signup";
import { AuthPage, authLabelClassName, lockedInputClassName } from "./auth-page";
import { CodeStep, SendFailedBanner } from "./code-step";

/** 地址里的 next（白名单内才要），带到下一个页面。 */
export function nextQuery(): string {
  const next = new URLSearchParams(window.location.search).get("next");
  return next && safeNext(next) === next ? `?next=${encodeURIComponent(next)}` : "";
}

/**
 * 找回密码：填邮箱 → 输入验证码 → 设置新密码（样稿 26-01 至 26-13）。
 * 不管邮箱有没有注册，发送之后都进入验证码页，文字一样。
 */
export function ForgotPassword() {
  const router = useRouter();
  const { error: configError } = useAuth();
  const [step, setStep] = useState<{ email: string; recent: boolean } | null>(null);
  const [fieldError, setFieldError] = useState("");
  const [failed, setFailed] = useState<FailureReason | null>(null);
  const [busy, setBusy] = useState(false);
  // 不受控的输入框，提交时才读：页面是服务端渲染的，脚本接管之前填的字（慢手机、浏览器自动填充）
  // 不会触发 onChange，放在 state 里会丢。登录表单也是提交时读。
  const input = useRef<HTMLInputElement>(null);
  const [lastEmail, setLastEmail] = useState("");
  const errorId = useId();

  useEffect(() => {
    // 登录页填过的邮箱（只在内存里带过来）。取出即清空，所以 StrictMode 第二次拿到 null 时不覆盖。
    const prefill = takePrefillEmail();
    if (prefill && input.current && !input.current.value) input.current.value = prefill;
  }, []);

  const check = (value: string) => validateAuth("forgot", { email: value, password: "" }).email;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFailed(null);
    const value = input.current?.value ?? "";
    const invalid = check(value) ?? "";
    setFieldError(invalid);
    if (invalid) {
      input.current?.focus();
      return;
    }
    const address = value.trim();
    setBusy(true);
    const result = await sendCode("recovery", address);
    setBusy(false);
    if (result.kind === "failed") setFailed(result.reason);
    else setStep({ email: address, recent: result.kind === "recent" });
  }

  if (step)
    return (
      <CodeStep
        kind="recovery"
        email={step.email}
        recent={step.recent}
        onDone={(userId) => {
          markRecovered(userId);
          forgetOldLink();
          router.replace(`/reset-password${nextQuery()}`);
        }}
        onChangeEmail={() => {
          setLastEmail(step.email);
          setStep(null);
        }}
        onLogin={() => router.push(`/login${nextQuery()}`)}
      />
    );

  return (
    <AuthPage title="找回密码">
      <p className="m-0">填注册时用的邮箱。验证码会发到这个邮箱，收到后回到这一页输入。</p>
      {configError ? (
        <Banner tone="alert" title={configError} />
      ) : failed ? (
        <SendFailedBanner reason={failed} />
      ) : null}
      <form onSubmit={submit} noValidate className="grid gap-3">
        <div className="grid gap-1.5">
          <label className="grid gap-1.5">
            <span className={authLabelClassName}>邮箱</span>
            <input
              ref={input}
              name="email"
              type="email"
              autoComplete="email"
              defaultValue={lastEmail}
              disabled={busy}
              aria-invalid={fieldError ? true : undefined}
              aria-describedby={fieldError ? errorId : undefined}
              className={cx(inputClassName, lockedInputClassName)}
              onChange={(event) => {
                if (fieldError) setFieldError(check(event.target.value) ?? "");
              }}
            />
          </label>
          {fieldError ? <FieldError id={errorId}>{fieldError}</FieldError> : null}
        </div>
        <div className="mt-1 grid gap-2">
          <Button type="submit" size="lg" block loading={busy} disabled={!!configError}>
            {busy ? "正在发送" : "发送验证码"}
          </Button>
          <Button
            variant="ghost"
            block
            disabled={busy}
            onClick={() => router.push(`/login${nextQuery()}`)}
          >
            回到登录
          </Button>
        </div>
      </form>
    </AuthPage>
  );
}

"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { safeNext, validateAuth } from "@/components/auth-form";
import { useAuth } from "@/components/auth-provider";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { FieldError, inputClassName } from "@/components/ui/field";
import { arrivedWithOldLink } from "@/lib/address-credentials";
import { clearRecoveryMark, recoveredRecently, setPassword } from "@/lib/email-code";
import { FAILURE_TEXT, type FailureReason } from "@/lib/failure-text";
import { setFlashNotice } from "@/lib/flash-notice";
import { AuthPage, authLabelClassName, lockedInputClassName } from "./auth-page";
import { OldLink } from "./old-link";

type View = { kind: "opening" } | { kind: "old-link" } | { kind: "form"; userId: string };

/**
 * 设置新密码（样稿 26-14 至 26-18）。
 *
 * 展位手机常共用，所以“已经登录”不够：只有这个标签页在最近 10 分钟内输对过找回密码的验证码
 * （`recoveredRecently`）才显示表单，否则拿到别人没退出的手机就能改掉密码。其余情况不出说明页：
 * 已登录回应用首页，没登录去“忘记密码”。从带凭证的旧链接打开时（启动时已从地址里去掉并记下）只显示“这个链接不再使用”。
 */
export function SetPassword() {
  const router = useRouter();
  const { session, loading } = useAuth();
  const [view, setView] = useState<View>({ kind: "opening" });
  const userId = session?.user.id ?? null;
  const formUser = view.kind === "form" ? view.userId : null;
  const isOldLink = view.kind === "old-link";

  useEffect(() => {
    // 旧链接标记和 sessionStorage 只能在浏览器里读，所以在挂载后的 effect 里决定显示什么。
    if (isOldLink) return;
    if (arrivedWithOldLink()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setView({ kind: "old-link" });
      return;
    }
    // 表单已经打开、还是同一个人：不再判断，填到一半不会因为过了 10 分钟而消失。
    if (loading || (userId && userId === formUser)) return;
    if (userId && recoveredRecently(userId)) setView({ kind: "form", userId });
    else {
      setView({ kind: "opening" });
      router.replace(userId ? "/record" : "/forgot-password");
    }
  }, [loading, userId, formUser, isOldLink, router]);

  if (view.kind === "old-link") return <OldLink kind="recovery" />;
  if (view.kind === "opening")
    return (
      <div className="grid min-h-[60dvh] place-items-center font-sans text-body text-muted">
        <p role="status" className="m-0">
          正在打开…
        </p>
      </div>
    );
  return <NewPasswordForm key={view.userId} userId={view.userId} />;
}

type Errors = { password?: string; again?: string };

function checkPasswords(password: string, again: string): Errors {
  const errors: Errors = {};
  const invalid = validateAuth("reset", { email: "", password }).password;
  if (invalid) errors.password = invalid;
  if (!again) errors.again = "请再输一次新密码";
  else if (again !== password) errors.again = "两次输入的密码不一样";
  return errors;
}

function NewPasswordForm({ userId }: { userId: string }) {
  const router = useRouter();
  const [password, setPasswordValue] = useState("");
  const [again, setAgain] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [failed, setFailed] = useState<FailureReason | null>(null);
  const [busy, setBusy] = useState(false);
  // 上一次提交没有明确结果时用的密码：这次服务器说“和现在的一样”，说明那次其实已经改成了。
  const unclear = useRef<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const second = useRef<HTMLInputElement>(null);
  const [focusTick, setFocusTick] = useState(0);
  const id = useId();

  useEffect(() => {
    // 第一个出错的字段拿焦点；提交期间输入框是禁用的，等重新启用后再聚焦。
    if (focusTick) (errors.password ? first : second).current?.focus();
    // 只在提交之后聚焦一次，输入时错误变化不抢焦点。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusTick]);

  const refuse = (found: Errors) => {
    setErrors(found);
    setFocusTick((tick) => tick + 1);
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setFailed(null);
    const found = checkPasswords(password, again);
    if (found.password || found.again) return refuse(found);
    setErrors({});
    setBusy(true);
    const result = await setPassword(userId, password);
    if (result.kind === "failed") {
      unclear.current = password;
      setFailed(result.reason);
    } else if (result.kind === "same" && unclear.current !== password)
      refuse({ password: "新密码不能和现在的密码一样，请换一个。" });
    else if (result.kind === "too-weak") refuse({ password: "密码至少 8 个字符" });
    else {
      clearRecoveryMark();
      // not-me：另一个标签页换了账号，这里没有改任何密码，回首页，不说“已经改好”。
      if (result.kind !== "not-me") setFlashNotice("密码已经改好");
      router.replace(safeNext(new URLSearchParams(window.location.search).get("next")));
      return; // 保持“正在保存”直到新页面替换这一页。
    }
    setBusy(false);
  }

  const recheck = (nextPassword: string, nextAgain: string) => {
    if (!errors.password && !errors.again) return;
    const found = checkPasswords(nextPassword, nextAgain);
    setErrors({
      password: errors.password && found.password,
      again: errors.again && found.again,
    });
  };

  return (
    <AuthPage title="设置新密码">
      {failed ? (
        <Banner tone="alert" title="没能确认密码有没有改成">
          {FAILURE_TEXT[failed]}填的内容还在。
        </Banner>
      ) : null}
      <form onSubmit={submit} noValidate className="grid gap-3">
        <div className="grid gap-1.5">
          <label className="grid gap-1.5">
            <span className={authLabelClassName}>新密码</span>
            <input
              ref={first}
              name="password"
              type="password"
              autoComplete="new-password"
              value={password}
              disabled={busy}
              aria-invalid={errors.password ? true : undefined}
              aria-describedby={`${id}-first`}
              className={cx(inputClassName, lockedInputClassName)}
              onChange={(event) => {
                setPasswordValue(event.target.value);
                recheck(event.target.value, again);
              }}
            />
          </label>
          {errors.password ? (
            <FieldError id={`${id}-first`}>{errors.password}</FieldError>
          ) : (
            <p id={`${id}-first`} className="m-0 px-0.5 text-meta text-muted">
              至少 8 个字符。
            </p>
          )}
        </div>
        <div className="grid gap-1.5">
          <label className="grid gap-1.5">
            <span className={authLabelClassName}>再输一次新密码</span>
            <input
              ref={second}
              name="password-again"
              type="password"
              autoComplete="new-password"
              value={again}
              disabled={busy}
              aria-invalid={errors.again ? true : undefined}
              aria-describedby={errors.again ? `${id}-second` : undefined}
              className={cx(inputClassName, lockedInputClassName)}
              onChange={(event) => {
                setAgain(event.target.value);
                recheck(password, event.target.value);
              }}
            />
          </label>
          {errors.again ? <FieldError id={`${id}-second`}>{errors.again}</FieldError> : null}
        </div>
        <Button type="submit" size="lg" block loading={busy} className="mt-1">
          {busy ? "正在保存" : "保存新密码"}
        </Button>
      </form>
    </AuthPage>
  );
}

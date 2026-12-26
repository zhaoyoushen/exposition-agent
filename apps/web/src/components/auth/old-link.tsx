import Link from "next/link";
import { buttonClassName } from "@/components/ui/button";
import { AuthPage } from "./auth-page";

/**
 * 旧邮件里的链接（样稿 26-21、26-22）：不判断链接有没有效，不显示任何账号信息。
 *
 * 旧链接可能真的带着能用的登录凭证。应用启动时已经从地址里去掉（lib/address-credentials.ts），
 * 这里不再读地址。
 */
export function OldLink({ kind }: { kind: "signup" | "recovery" }) {
  const login = (variant: "primary" | "ghost") => (
    <Link
      href="/login"
      className={buttonClassName({
        variant,
        size: variant === "primary" ? "lg" : "md",
        block: true,
      })}
    >
      去登录
    </Link>
  );
  return (
    <AuthPage title="这个链接不再使用" icon>
      {kind === "signup" ? (
        <>
          <p className="m-0">现在注册改用邮件里的 6 位验证码。</p>
          <p className="m-0">请先登录。如果提示邮箱还没确认，就在登录页重新获取验证码。</p>
          <div className="mt-1 grid gap-2">{login("primary")}</div>
        </>
      ) : (
        <>
          <p className="m-0">现在找回密码改用邮件里的 6 位验证码。</p>
          <div className="mt-1 grid gap-2">
            <Link href="/forgot-password" className={buttonClassName({ size: "lg", block: true })}>
              重新获取验证码
            </Link>
            {login("ghost")}
          </div>
        </>
      )}
    </AuthPage>
  );
}

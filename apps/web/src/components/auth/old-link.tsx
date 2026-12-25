"use client";

import Link from "next/link";
import { useEffect } from "react";
import { buttonClassName } from "@/components/ui/button";
import { AuthPage } from "./auth-page";

/** 旧邮件链接会带来的参数：PKCE 的 code、implicit 的 #access_token、GoTrue 的错误说明等。 */
const OLD_PARAMS = ["code", "token", "token_hash", "access_token", "refresh_token", "type"];

export function hasOldLinkParams(location: Pick<Location, "search" | "hash">): boolean {
  const query = new URLSearchParams(location.search);
  return (
    location.hash.length > 1 ||
    OLD_PARAMS.some((key) => query.has(key)) ||
    /[?&]error/.test(location.search)
  );
}

/**
 * 旧邮件里的链接（样稿 26-21、26-22）：不判断链接有没有效，不显示任何账号信息。
 *
 * 旧链接可能真的带着能用的登录凭证（`#access_token=…`）。这里不用它登录，还要马上把它从地址栏和
 * 这一条浏览历史里去掉，免得下一个用这台手机的人复制出来。
 */
export function OldLink({ kind }: { kind: "signup" | "recovery" }) {
  useEffect(() => {
    if (window.location.search || window.location.hash)
      window.history.replaceState(null, "", window.location.pathname);
  }, []);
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

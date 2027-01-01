"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { useAuth } from "./auth-provider";

/**
 * 只给未登录用户看的内容（介绍页，backlog EA-16）。
 *
 * 登录状态恢复完成之前不渲染 children，只显示“正在打开…”：已登录用户绝不能先闪一下介绍页
 * （QA EA-QA-10：曾经可见 200–240ms）。服务端渲染时登录状态未知，输出的也只是这行等待文字。
 * 已登录 → replace 到工作页（返回键不会回到介绍页）；未登录或认证服务不可用 → 显示介绍页。
 */
export function SignedOutOnly({ to, children }: { to: string; children: ReactNode }) {
  const router = useRouter();
  const { session, localUserId, loading } = useAuth();
  // 手机上存着登录、只是现在换不到新的（本机账号，ADR 0020）：也进工作页。
  const signedIn = Boolean(session || localUserId);
  useEffect(() => {
    if (signedIn) router.replace(to);
  }, [signedIn, router, to]);
  if (loading || signedIn)
    return (
      <p role="status" className="m-0 py-16 text-center text-meta text-muted">
        正在打开…
      </p>
    );
  return <>{children}</>;
}

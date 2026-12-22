"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useAuth } from "./auth-provider";

/**
 * 已登录用户打开介绍页时直接跳到工作页（backlog EA-16）。
 * 用 replace：返回键不会回到介绍页再被弹回来。会话恢复前不做判断，未登录用户照常看介绍页。
 */
export function SignedInRedirect({ to }: { to: string }) {
  const router = useRouter();
  const { session } = useAuth();
  useEffect(() => {
    if (session) router.replace(to);
  }, [session, router, to]);
  return null;
}

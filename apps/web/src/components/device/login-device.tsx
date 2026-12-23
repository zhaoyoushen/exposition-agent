"use client";

/**
 * 登录页上和本机内容有关的两件事（EA-08；states.md 通用规则“登录过期”、§1.1、§8.2“被动退出”）：
 *
 * 1. 登录过期（被动退出）后到这里：信息横幅“登录已过期，请重新登录”，正文“这台手机上还有 N 条没上传的
 *    内容，登录后会继续上传。”（N 为 0 时只显示标题）。N 只算这台手机上最后一个有会话的账号（架构师 Q10），
 *    别的账号的不算、不显示。被动退出不清除本机内容和已删除清单。
 * 2. 30 天硬上限在登录页也执行（“没人登录时不处理到期”的唯一例外）：打开、回到前台、每 60 秒检查一次。
 */
import { useEffect, useState } from "react";
import { getMeta, listItems } from "@/lib/local-queue/store";
import { queueApi } from "@/lib/local-queue/queue-api";
import { SyncEngine } from "@/lib/local-queue/sync";
import { EXPIRY_CHECK_MS } from "@/lib/local-queue/time";
import { Banner } from "../ui/banner";
import { LAST_SESSION_KEY } from "./device-queue";

/** 被动退出的标记（本标签页）：`auth-provider.tsx` 在登录过期退出前写下，登录页读一次。 */
export const AUTH_EXPIRED_KEY = "auth_expired";

export function LoginDeviceNotice() {
  const [expired, setExpired] = useState(false);
  const [count, setCount] = useState(0);

  useEffect(() => {
    let active = true;
    const engine = new SyncEngine({ api: queueApi, sessionUser: () => null });
    const check = async () => {
      await engine.runExpiry().catch(() => undefined);
      const last = await getMeta<string>(LAST_SESSION_KEY).catch(() => null);
      const items = last ? await listItems(last).catch(() => []) : [];
      if (active) setCount(items.length);
    };
    if (sessionStorage.getItem(AUTH_EXPIRED_KEY))
      void Promise.resolve().then(() => active && setExpired(true));
    void check();
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    const timer = window.setInterval(() => void check(), EXPIRY_CHECK_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (!expired) return null;
  return (
    <Banner tone="info" title="登录已过期，请重新登录" className="mb-4">
      {count > 0 ? `这台手机上还有 ${count} 条没上传的内容，登录后会继续上传。` : null}
    </Banner>
  );
}

"use client";

/**
 * 记录首页的提示卡（EA-21；样稿 13-05 管理员、13-15 成员；states.md §7“首页提示卡的规则”）。
 *
 * | 卡片 | 谁看到 | 出现的条件 | 什么时候不再出现 |
 * |---|---|---|---|
 * | 填写发件人资料 | 所有人 | 英文姓名为空 | 英文姓名保存后；点 ✕ |
 * | 邀请同事一起记 | 只有管理员 | 这台手机上没生成过邀请链接 | 在这台手机上生成邀请链接后；点 ✕ |
 *
 * - 顺序固定：“填写发件人资料”在上。最多两张；
 * - 展会举办期间两张都不显示（PO 2026-12-22、2026-12-30）：展位上首页只留记录的入口；
 * - 英文姓名来自外壳本来就读的 `/profile`（`useShell().senderName`），不另发请求；不知道（离线）就不显示；
 * - “关掉了 / 生成过链接”两个标记按账号记在这台手机上（`lib/onboarding.ts`）。读出来之前什么都不画，
 *   读不出来当作已关掉。各记各的，关掉一张不影响另一张。主动退出时删掉；
 * - ✕ 的可点区域 48×48px，和文字链接不重叠。关掉后焦点移到剩下的那张卡片；没有卡片了，移到
 *   “刚刚记的”标题（`focusAfterLast`）。
 *
 * 卡片放在两个入口下面、“刚刚记的”上面，所以出现和消失只会让“刚刚记的”移位，上面的按钮不动。
 */
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { isInDates, type Exhibition } from "@/lib/exhibition-context";
import {
  readMark,
  setMark,
  tipInviteDoneKey,
  tipSenderClosedKey,
  type HomeTip,
} from "@/lib/onboarding";
import { useShell } from "../shell/shell-provider";
import { cx, focusRing } from "../ui/cx";

const TIPS: Record<HomeTip, { title: string; body: string; href: string }> = {
  sender: { title: "填写发件人资料", body: "英文姓名还没填，邮件落款要用。", href: "/me/sender" },
  invite: { title: "邀请同事一起记", body: "同事的客户会汇总到同一张 Excel。", href: "/team" },
};

const KEY: Record<HomeTip, (userId: string) => string> = {
  sender: tipSenderClosedKey,
  invite: tipInviteDoneKey,
};

export function HomeTips({
  exhibition,
  now,
  focusAfterLast,
}: {
  exhibition: Exhibition;
  now: number;
  /** 最后一张卡片关掉后，把焦点移到哪里（“刚刚记的”标题）。 */
  focusAfterLast: () => void;
}) {
  const { me, userId, senderName, offline } = useShell();
  // null：标记还没读出来。
  const [closed, setClosed] = useState<Record<HomeTip, boolean> | null>(null);
  const list = useRef<HTMLDivElement>(null);
  // 关掉一张之后要移焦点：等这一张从页面上消失再移。
  const moveFocus = useRef(false);

  useEffect(() => {
    let active = true;
    void Promise.all([readMark(KEY.sender(userId)), readMark(KEY.invite(userId))]).then(
      ([sender, invite]) => {
        if (active) setClosed({ sender, invite });
      },
    );
    return () => {
      active = false;
    };
  }, [userId]);

  const shown: HomeTip[] = [];
  if (closed && !offline && !isInDates(exhibition, new Date(now))) {
    // 只有确实读到了、而且是空的才显示；不知道（null、接口没带）就不显示。
    if (!closed.sender && typeof senderName === "string" && !senderName.trim())
      shown.push("sender");
    if (!closed.invite && me?.role === "admin") shown.push("invite");
  }

  const count = shown.length;
  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    const next = list.current?.querySelector<HTMLElement>("a");
    if (next) next.focus();
    else focusAfterLast();
  }, [count, focusAfterLast]);

  if (!count) return null;

  const close = (tip: HomeTip) => {
    moveFocus.current = true;
    setClosed((old) => (old ? { ...old, [tip]: true } : old));
    void setMark(KEY[tip](userId));
  };

  return (
    <div ref={list} className="grid gap-2">
      {shown.map((tip) => (
        <div
          key={tip}
          data-home-tip={tip}
          className="grid grid-cols-[minmax(0,1fr)_auto] items-center rounded-lg bg-surface"
        >
          <Link
            href={TIPS[tip].href}
            className={cx(
              "grid min-h-12 gap-0.5 rounded-lg py-3 pr-1 pl-4 text-inherit no-underline",
              focusRing,
            )}
          >
            <b className="text-body text-booth-deep">{TIPS[tip].title} ›</b>
            <span className="text-meta text-ink-2">{TIPS[tip].body}</span>
          </Link>
          <button
            type="button"
            aria-label={`关闭“${TIPS[tip].title}”提示`}
            onClick={() => close(tip)}
            className={cx(
              "mr-1 grid size-12 cursor-pointer place-items-center rounded-md bg-transparent text-body text-ink-2",
              focusRing,
            )}
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>
      ))}
    </div>
  );
}

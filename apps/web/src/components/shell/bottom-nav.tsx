"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { ReactNode } from "react";
import { cx, focusRing } from "../ui/cx";
import { InboxIcon, MicIcon, PeopleIcon, PersonIcon } from "./nav-icons";
import { useDeviceQueue } from "../device/device-queue";
import { useMinuteClock } from "../device/sync-panel";
import { isUnuploadable, stageOf } from "@/lib/local-queue/time";
import { useShell } from "./shell-provider";

type NavItem = { href: string; label: string; icon: ReactNode; badge?: boolean };

/** 底部四个入口（ia-and-flows §1）：按现场任务组织，顺序固定。 */
const items: NavItem[] = [
  { href: "/record", label: "记录", icon: <MicIcon /> },
  { href: "/inbox", label: "待处理", icon: <InboxIcon />, badge: true },
  { href: "/leads", label: "客户", icon: <PeopleIcon /> },
  { href: "/me", label: "我的", icon: <PersonIcon /> },
];

/** 当前路径属于哪个入口：/leads 和 /me 下的子页面也算选中。 */
export function isActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * 底部导航：放在拇指区（visual-direction §2.3），只出现在“带底部导航的页面”上（路由组 `(tabs)`）。
 *
 * - sticky 贴底，并且必须是 AppPage 的最后一个子元素（同 ActionBar 的条件）；
 * - 底部加 `env(safe-area-inset-bottom)`，iPhone 的 Home 指示条区域不放按钮；
 * - 选中项用 aria-current="page" 表达，读屏能听到“当前页面”；颜色和粗细只是辅助；
 * - “待处理”角标的数字同时放进链接的可访问名称（“待处理，5 条”），角标本身 aria-hidden。
 */
export function BottomNav() {
  const pathname = usePathname();
  const { pendingCount, current } = useShell();
  const queue = useDeviceQueue();
  // 本机的转写失败也属于“需要重试”，算进角标（Designer 界面 6）。
  const localRetry = queue.items.filter(
    (item) => item.state === "transcribe_failed" && item.exhibitionId === current?.id,
  ).length;
  const badgeCount = (pendingCount ?? 0) + localRetry;
  // 有内容 24 小时内删除时，别的标签页上“记录”带红点（17-04；被移除成员的内容不触发）。
  const now = useMinuteClock();
  const urgent = queue.items.some(
    (item) => !isUnuploadable(item) && stageOf(item, now) === "warning",
  );
  return (
    <nav
      aria-label="主导航"
      className="sticky bottom-0 z-10 border-t border-line bg-surface pb-[env(safe-area-inset-bottom)]"
    >
      <ul className="m-0 mx-auto grid w-full max-w-xl list-none grid-cols-4 p-0">
        {items.map((item) => {
          const active = isActive(pathname, item.href);
          const count = item.badge ? badgeCount : 0;
          const dot = item.href === "/record" && urgent && !active;
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={active ? "page" : undefined}
                className={cx(
                  "relative flex min-h-14 flex-col items-center justify-center gap-0.5 pt-1.5 pb-1 text-label no-underline",
                  active ? "font-bold text-booth-deep" : "font-semibold text-muted",
                  "active:bg-neutral-tint",
                  focusRing,
                  "focus-visible:-outline-offset-3",
                )}
              >
                {/* 选中项顶部的短横条：颜色之外再给一个形状提示。 */}
                {active ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-0 h-0.75 w-8 rounded-full bg-booth"
                  />
                ) : null}
                <span className="relative">
                  {item.icon}
                  {dot ? (
                    <span
                      aria-hidden="true"
                      className="absolute -top-0.5 -right-1 size-2.5 rounded-full border-2 border-surface bg-alert"
                    />
                  ) : null}
                  {count > 0 ? (
                    <span
                      aria-hidden="true"
                      className="absolute -top-1.5 -right-3 inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-signal px-1 font-num text-label text-ink tabular-nums"
                    >
                      {count > 99 ? "99+" : count}
                    </span>
                  ) : null}
                </span>
                <span>
                  {item.label}
                  {count > 0 ? <span className="sr-only">，{count} 条</span> : null}
                  {dot ? <span className="sr-only">，有内容 24 小时内删除</span> : null}
                </span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { LogoutSheet, useLogoutFlow } from "../device/logout-flow";
import { ShellGate } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { cx, focusRing } from "../ui/cx";
import { CompanyBackgroundForm } from "./company-background-form";

/**
 * “我的”首页（ia-and-flows §2）：本人和团队、展会入口、公司背景、退出登录。
 * 发件人资料（EA-10）由对应故事加入。
 *
 * “这台手机”（EA-08、EA-17）：已删除的内容（17-08）、数据去向说明（§1.2）。退出登录时本机有没上传的
 * 内容先提示（§8.2，样稿 16），见 `logout-flow.tsx`。
 */
export function MePage() {
  const { me, email, current, signOut } = useShell();
  const logout = useLogoutFlow(signOut);

  return (
    <ShellGate>
      <h1 className="m-0 mb-3 text-title font-bold">我的</h1>
      <Card as="section" aria-labelledby="me-account" className="mb-4">
        <h2 id="me-account" className="sr-only">
          账号与团队
        </h2>
        <p className="m-0 text-body font-bold [overflow-wrap:anywhere]">
          {me?.display_name || email}
        </p>
        <p className="m-0 text-meta text-muted [overflow-wrap:anywhere]">{email}</p>
        {me ? (
          <p className="m-0 mt-1 text-meta text-ink-2">
            {me.team.name} · {me.role === "admin" ? "管理员" : "成员"}
          </p>
        ) : null}
      </Card>

      <nav aria-label="我的设置" className="mb-4">
        <ul className="m-0 list-none overflow-clip rounded-lg bg-surface p-0">
          <MenuLink href="/me/exhibitions" hint={current ? `当前：${current.name}` : undefined}>
            我的展会
          </MenuLink>
          {current ? (
            <MenuLink href={`/me/exhibitions/${current.id}`}>当前展会设置</MenuLink>
          ) : null}
          {/* EA-03 团队成员与邀请链接：入口在“我的”下面（EA-16 外壳）。 */}
          <MenuLink href="/team">团队成员</MenuLink>
        </ul>
      </nav>

      <nav aria-label="这台手机" className="mb-4">
        <h2 className="m-0 mb-2 text-body font-semibold">这台手机</h2>
        <ul className="m-0 list-none overflow-clip rounded-lg bg-surface p-0">
          <MenuLink href="/me/device/deleted">已删除的内容</MenuLink>
          <MenuLink href="/me/data-use">数据去向说明</MenuLink>
        </ul>
      </nav>

      <Card as="section" aria-labelledby="me-company" className="mb-4">
        <h2 id="me-company" className="m-0 mb-3 text-body font-semibold">
          公司背景
        </h2>
        <CompanyBackgroundForm />
      </Card>

      {logout.direct.error ? (
        <p role="alert" className="m-0 mb-2 text-meta text-alert-ink">
          {logout.direct.error}
        </p>
      ) : null}
      <Button
        variant="ghost"
        block
        disabled={logout.direct.busy}
        onClick={() => void logout.begin()}
      >
        退出登录
      </Button>
      {logout.open ? (
        <LogoutSheet open variant="logout" onClose={logout.close} signOut={signOut} />
      ) : null}
    </ShellGate>
  );
}

function MenuLink({ href, hint, children }: { href: string; hint?: string; children: ReactNode }) {
  return (
    <li className="border-b border-line last:border-b-0">
      <Link
        href={href}
        className={cx(
          "flex min-h-14 items-center gap-3 px-4 py-2 text-ink no-underline active:bg-neutral-tint",
          focusRing,
          "focus-visible:-outline-offset-3",
        )}
      >
        <span className="min-w-0 flex-1">
          <span className="block text-body font-semibold">{children}</span>
          {hint ? <span className="block truncate text-meta text-muted">{hint}</span> : null}
        </span>
        <span aria-hidden="true" className="text-title text-muted">
          ›
        </span>
      </Link>
    </li>
  );
}

"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import type { Exhibition } from "@/lib/exhibition-context";
import { Banner, BannerAction } from "../ui/banner";
import { Button, buttonClassName } from "../ui/button";
import { EmptyState } from "../ui/empty-state";
import { useShell } from "./shell-provider";

/**
 * 外壳数据还没准备好时，页面内容统一显示什么：
 * - 读取中：一行“正在读取…”（role=status）；
 * - 读取失败：只显示错误和“重新读取”，不同时显示“加载中”（backlog EA-20 第 1 条在外壳里先做到）；
 * - 可用但最近一次切换展会失败：顶部一条红色横幅，内容照常显示。
 */
export function ShellGate({ children }: { children: ReactNode }) {
  const { status, error, reload } = useShell();
  if (status === "loading")
    return (
      <p role="status" className="m-0 py-10 text-center text-meta text-muted">
        正在读取…
      </p>
    );
  if (status === "error")
    return (
      <div role="alert">
        <EmptyState
          title="没有读取到你的展会"
          description={error || "请检查网络后重试。"}
          action={<Button onClick={reload}>重新读取</Button>}
        />
      </div>
    );
  return (
    <>
      {error ? (
        <Banner
          tone="alert"
          title="操作没有完成"
          action={<BannerAction onClick={reload}>刷新</BannerAction>}
          className="mb-3"
        >
          {error}
        </Banner>
      ) : null}
      {children}
    </>
  );
}

/**
 * 需要当前展会的页面（记录、客户）：有当前展会时传给页面；没有时按 states.md §0：
 * - 有展会但没有当前展会（多个展会同时在展期内、或从没打开过）：“先选一个展会”，
 *   主按钮“选择展会”打开切换面板，次按钮“新建展会”——不能只给新建，否则用户会建出重复的展会（Designer F1）；
 * - 一个展会都没有：“先建一个展会”+“新建展会”。
 */
export function WithCurrentExhibition({
  children,
  notice,
}: {
  children: (exhibition: Exhibition) => ReactNode;
  /**
   * 没有当前展会时放在空状态**上面**的提示（记录首页：被移除成员的“有 N 条内容无法上传”横幅，
   * PO、Designer 2026-12-23）。空状态本身不变。
   */
  notice?: ReactNode;
}) {
  const { current, exhibitions, setSwitcherOpen } = useShell();
  return (
    <ShellGate>
      {current ? null : notice}
      {current ? (
        children(current)
      ) : exhibitions.length ? (
        <EmptyState
          title="先选一个展会"
          description="记下的客户都会归到当前展会里。"
          action={
            <div className="flex flex-wrap justify-center gap-3">
              <Button onClick={() => setSwitcherOpen(true)} aria-haspopup="dialog">
                选择展会
              </Button>
              <Link
                href="/me/exhibitions/new"
                className={buttonClassName({ variant: "secondary" })}
              >
                新建展会
              </Link>
            </div>
          }
        />
      ) : (
        <EmptyState
          title="先建一个展会"
          description="记录和客户都按展会归档。建好后，展会期间打开应用会自动进入当天的展会。"
          action={
            <Link href="/me/exhibitions/new" className={buttonClassName()}>
              新建展会
            </Link>
          }
        />
      )}
    </ShellGate>
  );
}

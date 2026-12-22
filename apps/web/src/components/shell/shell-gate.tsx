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
 * 需要当前展会的页面（记录、客户）：没有展会时给一句说明和“新建展会”按钮，
 * 有展会时把当前展会传给页面。
 */
export function WithCurrentExhibition({
  children,
}: {
  children: (exhibition: Exhibition) => ReactNode;
}) {
  const { current, exhibitions } = useShell();
  return (
    <ShellGate>
      {current ? (
        children(current)
      ) : exhibitions.length ? (
        // 有展会但没有当前展会（例如上次打开的已读不到）：让用户选一个，而不是再建一个。
        <EmptyState
          title="先选一个展会"
          description="记录和客户都按展会归档。选好后，这里显示该展会的内容。"
          action={
            <Link href="/me/exhibitions" className={buttonClassName()}>
              选择展会
            </Link>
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

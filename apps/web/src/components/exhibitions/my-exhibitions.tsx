"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { apiRequest } from "@/lib/api-client";
import { exhibitionListSubtitle, type Exhibition } from "@/lib/exhibition-context";
import { FAILURE_TEXT, failureReason } from "@/lib/team-api";
import { ShellGate } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";
import { useStillHere } from "../shell/use-still-here";
import { Button, buttonClassName } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { EmptyState } from "../ui/empty-state";
import { StatusChip } from "../ui/status-chip";

/**
 * 我的展会列表：每行点进去把它设为当前展会并打开客户列表；右侧“设置”进入展会设置。
 * 先列出已有展会，列表下面是“新建展会”按钮（EA-20 第 3 条）；一个展会都没有时是空状态的主按钮。
 * 已结束的展会写完整的日期范围（exhibitionListSubtitle），顶部条和切换面板只写开始日期。
 *
 * 列表先用外壳已读取的展会（最多 100 个），“加载更多”再按页读取，不重复请求第一页。
 */
export function MyExhibitions() {
  const router = useRouter();
  const stillHere = useStillHere();
  const { exhibitions, current, switchExhibition } = useShell();
  const [more, setMore] = useState<Exhibition[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(
    exhibitions.length >= 100 ? 100 : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const now = new Date();
  const rows = [...exhibitions, ...more.filter((row) => !exhibitions.some((x) => x.id === row.id))];

  async function open(id: string) {
    // 切换照样生效；等结果时用户已经去了别的页面就不再跳转（EA-DEVICE-07）。
    if ((await switchExhibition(id)) && stillHere()) router.push("/leads");
  }

  async function loadMore() {
    if (nextOffset === null) return;
    setBusy(true);
    try {
      const page = (await apiRequest(`/exhibitions?offset=${nextOffset}&limit=100`)) as {
        items: Exhibition[];
        next_offset: number | null;
      };
      setMore((old) => [...old, ...page.items]);
      setNextOffset(page.next_offset);
    } catch (err) {
      setError(FAILURE_TEXT[failureReason(err)]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <ShellGate>
      <h1 className="m-0 mb-3 text-title font-bold">我的展会</h1>
      {error ? (
        <p role="alert" className="m-0 mb-3 text-meta text-alert-ink">
          {error}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          title="还没有展会"
          description="新建一个展会，就可以开始记录客户。"
          action={
            <Link href="/me/exhibitions/new" className={buttonClassName()}>
              新建展会
            </Link>
          }
        />
      ) : (
        <ul aria-label="展会列表" className="m-0 list-none overflow-clip rounded-lg bg-surface p-0">
          {rows.map((item) => (
            <li key={item.id} className="flex items-stretch border-b border-line last:border-b-0">
              <button
                type="button"
                onClick={() => void open(item.id)}
                className={cx(
                  "flex min-h-16 min-w-0 flex-1 cursor-pointer flex-col justify-center gap-0.5 bg-transparent px-4 py-2.5 text-left active:bg-neutral-tint",
                  focusRing,
                  "focus-visible:-outline-offset-3",
                )}
              >
                <span className="flex w-full items-center gap-2">
                  <span className="min-w-0 truncate text-body font-bold text-ink">{item.name}</span>
                  {item.id === current?.id ? <StatusChip tone="confirmed">当前</StatusChip> : null}
                </span>
                {/* 完整日期范围放不下时折成两行，不省略（states.md 通用规则“展会日期”）。 */}
                <span className="text-meta text-muted [overflow-wrap:anywhere]">
                  {exhibitionListSubtitle(item, now)}
                </span>
              </button>
              <Link
                href={`/me/exhibitions/${item.id}`}
                aria-label={`${item.name} 的设置`}
                className={cx(
                  "inline-flex min-w-16 items-center justify-center px-3 text-meta font-semibold text-booth-deep active:bg-neutral-tint",
                  focusRing,
                  "focus-visible:-outline-offset-3",
                )}
              >
                设置
              </Link>
            </li>
          ))}
        </ul>
      )}
      {nextOffset !== null ? (
        <Button variant="ghost" block className="mt-2" disabled={busy} onClick={loadMore}>
          {busy ? "正在加载" : "加载更多"}
        </Button>
      ) : null}
      {rows.length ? (
        <Link
          href="/me/exhibitions/new"
          className={buttonClassName({ variant: "secondary", block: true, className: "mt-4" })}
        >
          新建展会
        </Link>
      ) : null}
    </ShellGate>
  );
}

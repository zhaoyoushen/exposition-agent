"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import {
  exhibitionSubtitle,
  recordingHereSubtitle,
  sortForSwitcher,
} from "@/lib/exhibition-context";
import { buttonClassName } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { CheckIcon } from "../ui/icons";
import { Sheet } from "../ui/sheet";
import { useDeviceQueue } from "../device/device-queue";
import { SyncPill } from "../ui/sync-pill";
import { useShell } from "./shell-provider";

/**
 * 顶部上下文条（visual-direction §2.4，样稿 01、05）：左边当前展会（名称 · 第几天 · 时区），
 * 点一下打开切换面板；右边同步胶囊。顶部只放上下文信息，不放主操作（§2.3 拇指区）。
 * V1 不显示展位号（PO 2026-12-21）。
 */
/** 有展会和没有当前展会时共用的外观：同样的白底卡片和按下态（Designer M1）。 */
const contextCardClass =
  "flex min-h-14 min-w-0 flex-1 flex-col items-start justify-center rounded-md border border-line bg-surface px-3.5 py-1.5 text-left";

export function TopBar() {
  const router = useRouter();
  const { status, current, exhibitions, offline, setSwitcherOpen } = useShell();
  const queue = useDeviceQueue();
  const setOpen = setSwitcherOpen;
  const now = new Date();
  // `offline`：这次用手机上的副本打开，还没换成服务器的数据。
  const recordingHere =
    current && offline ? recordingHereSubtitle(current, exhibitions, now) : null;
  const subtitle = recordingHere ?? (current ? exhibitionSubtitle(current, now) : "");
  // 没有当前展会时整条可点：一个展会都没有 → 去新建；有展会 → 打开切换面板选一个。
  const noShows = exhibitions.length === 0;
  const emptyHint = noShows ? "点这里新建展会" : "点这里选择展会";
  return (
    // 名片拍完的那一屏（06-02）有自己的返回行，不显示展会条：页面里有 data-own-header 时收起。
    <header className="group-has-[[data-own-header]]/page:hidden sticky top-0 z-10 bg-paper pt-[calc(env(safe-area-inset-top)+0.75rem)] pb-2">
      <div className="mx-auto flex w-full max-w-xl items-center gap-2 px-4">
        {current ? (
          <button
            type="button"
            onClick={() => setOpen(true)}
            aria-haspopup="dialog"
            // 显式名称：把两行文字和“可切换”拼成一句，读屏读出来不会被拆成零碎的片段。
            aria-label={`当前展会：${current.name}，${subtitle}，点按切换展会`}
            className={cx(contextCardClass, "cursor-pointer active:bg-neutral-tint", focusRing)}
          >
            <span className="w-full truncate text-body font-bold text-ink">{current.name}</span>
            <span
              className={cx(
                "w-full truncate text-meta",
                recordingHere ? "font-semibold text-signal-ink" : "text-muted",
              )}
            >
              {subtitle}
            </span>
          </button>
        ) : status === "ready" ? (
          <button
            type="button"
            onClick={() => (noShows ? router.push("/me/exhibitions/new") : setOpen(true))}
            aria-haspopup={noShows ? undefined : "dialog"}
            className={cx(contextCardClass, "cursor-pointer active:bg-neutral-tint", focusRing)}
          >
            <span className="w-full truncate text-body font-bold text-ink">还没有当前展会</span>
            <span className="w-full truncate text-meta text-muted">{emptyHint}</span>
          </button>
        ) : (
          // 读取中或读取失败：不可点。失败时不能说“还没有当前展会”——其实是没读到（Designer M2）。
          <div className={contextCardClass}>
            <span className="w-full truncate text-body font-bold text-ink">
              {status === "loading" ? "正在读取展会…" : "没有读取到展会"}
            </span>
          </div>
        )}
        {/* 还没数出手机上有几条时（null）不画胶囊：不能先说“已全部上传”。 */}
        {queue.sync ? <SyncPill status={queue.sync} onOpen={() => queue.openPanel()} /> : null}
      </div>
      <ExhibitionSwitcher />
    </header>
  );
}

/**
 * 切换展会面板：列出外壳已读取的展会，当前的那个带对勾。
 * 切换先写回服务器再改界面（见 ShellState.switchExhibition），失败时面板不关，显示原因。
 */
function ExhibitionSwitcher() {
  const { exhibitions, current, switchExhibition, switcherOpen, setSwitcherOpen } = useShell();
  const open = switcherOpen;
  const onClose = () => setSwitcherOpen(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const now = new Date();

  async function choose(id: string) {
    setBusyId(id);
    setFailed(false);
    const ok = await switchExhibition(id);
    setBusyId(null);
    if (ok) onClose();
    else setFailed(true);
  }

  return (
    // 没有当前展会时是“选择”，有当前展会时是“切换”（Designer F1）。
    <Sheet open={open} onClose={onClose} title={current ? "切换展会" : "选择展会"}>
      {failed ? (
        <p role="alert" className="m-0 mb-3 rounded-md bg-alert-tint px-3.5 py-3 text-alert-ink">
          切换失败，请检查网络后重试。
        </p>
      ) : null}
      {/*
       * grid-cols-[minmax(0,1fr)]：网格列默认按内容的最小宽度撑开，单行省略的副标题（nowrap）会把整行
       * 撑到几百像素宽，“当前”和对勾被挤出屏幕（EA-20 视觉验收）。限制为可收缩的一列。
       */}
      <ul className="m-0 mb-4 grid list-none grid-cols-[minmax(0,1fr)] gap-2 p-0">
        {sortForSwitcher(exhibitions, now).map((item) => {
          const selected = item.id === current?.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                aria-current={selected ? "true" : undefined}
                aria-busy={busyId === item.id || undefined}
                disabled={busyId !== null}
                onClick={() => void choose(item.id)}
                className={cx(
                  "flex min-h-14 w-full cursor-pointer items-center gap-3 rounded-md border px-3.5 py-2 text-left disabled:cursor-wait",
                  selected ? "border-booth bg-booth-tint" : "border-line bg-surface",
                  "active:bg-neutral-tint",
                  focusRing,
                )}
              >
                {/* 展会名最多两行，任意位置折行，放不下时省略号；副标题一行，省略号（Designer 2026-12-23）。 */}
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-2 text-body font-bold text-ink [overflow-wrap:anywhere]">
                    {item.name}
                  </span>
                  <span className="block truncate text-meta text-muted">
                    {exhibitionSubtitle(item, now)}
                  </span>
                </span>
                {selected ? (
                  <span className="inline-flex shrink-0 items-center gap-1 text-meta font-semibold text-booth-deep">
                    <CheckIcon />
                    当前
                  </span>
                ) : busyId === item.id ? (
                  <span className="shrink-0 text-meta text-muted">正在切换…</span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>
      <Link
        href="/me/exhibitions"
        onClick={onClose}
        className={buttonClassName({ variant: "secondary", block: true })}
      >
        管理展会
      </Link>
    </Sheet>
  );
}

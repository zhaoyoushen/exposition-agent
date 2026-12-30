"use client";

/**
 * 已删除的内容（样稿 17-08；states.md §1.1、Designer Q7）：带返回的二级页，只读列表，只显示当前账号的。
 * 按删除时间分组，新的在上；组标题写实际删除的时间（已发生的一律写日期）和条数；录音读不出的单独成组，
 * 组标题“3月12日 10:24 · 录音读不出”，同一时刻两种都有时录音读不出的组在上。
 */
import { useEffect, useState } from "react";
import { listDeleted } from "@/lib/local-queue/store";
import { deletedAtLabel } from "@/lib/local-queue/time";
import type { DeletedEntry } from "@/lib/local-queue/types";
import { EmptyState } from "../ui/empty-state";
import { deletedLine } from "./deletion-notice";
import { useDeviceQueue } from "./device-queue";
import { KeepTogether } from "../ui/keep-together";

type Group = { key: string; title: string; entries: DeletedEntry[] };

export function groupDeleted(entries: DeletedEntry[]): Group[] {
  const groups = new Map<string, Group>();
  const sorted = [...entries].sort(
    (a, b) =>
      b.deletedAt.localeCompare(a.deletedAt) ||
      Number(b.reason === "storage_lost") - Number(a.reason === "storage_lost"),
  );
  for (const entry of sorted) {
    const lost = entry.reason === "storage_lost";
    const minute = entry.deletedAt.slice(0, 16);
    // 录音和名片照片读不出的分成两组（Designer 2026-12-25）。
    const lostKind = entry.captureKind === "card" ? "名片照片读不出" : "录音读不出";
    const key = `${minute}:${lost ? lostKind : "deleted"}`;
    const label = deletedAtLabel(Date.parse(entry.deletedAt));
    if (!groups.has(key))
      groups.set(key, {
        key,
        title: lost ? `${label} · ${lostKind}` : `${label} 删除`,
        entries: [],
      });
    groups.get(key)!.entries.push(entry);
  }
  return [...groups.values()];
}

export function DeletedPage() {
  const queue = useDeviceQueue();
  const [entries, setEntries] = useState<DeletedEntry[] | null>(null);
  useEffect(() => {
    if (!queue.userId) return;
    let active = true;
    void listDeleted(queue.userId).then((rows) => active && setEntries(rows));
    return () => {
      active = false;
    };
  }, [queue.userId, queue.unnotified.length]);
  return (
    <div className="grid gap-3">
      <h1 className="m-0 text-title font-bold">已删除的内容</h1>
      <p className="m-0 text-meta text-muted">
        这台手机上到期还没上传而自动删除的内容，以及录音、名片照片读不出的内容。只记名称和时间，内容不能恢复。最多保留
        90 天、200 条，退出登录后清空。
      </p>
      {entries && entries.length === 0 ? <EmptyState title="没有被删除的内容" /> : null}
      {entries
        ? groupDeleted(entries).map((group) => (
            <section key={group.key} className="grid gap-1">
              <h2 className="m-0 text-body font-semibold">
                <KeepTogether text={`${group.title} · ${group.entries.length} 条`} />
              </h2>
              <ul className="m-0 list-none divide-y divide-line rounded-md border border-line bg-surface p-0">
                {group.entries.map((entry) => (
                  <li key={entry.itemId} className="px-3 py-2 text-body">
                    <KeepTogether text={deletedLine(entry)} />
                  </li>
                ))}
              </ul>
            </section>
          ))
        : null}
    </div>
  );
}

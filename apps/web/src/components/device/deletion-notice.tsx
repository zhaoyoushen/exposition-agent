"use client";

/**
 * 删除后告知（样稿 17-06、17-07、20-03；states.md §1.1“删除后告知”“录音读不出”）。
 *
 * - 只在内容所属的账号登录时显示（队列只给出当前账号的清单），只出现一次（关掉后标 notified）；
 * - 同一时间有多次删除没告知时合成一个面板；录音读不出的单独一个面板，**先出**，关掉后再出到期删除的；
 * - 列表是纯文字行：客户名称 · 记录时间；没有名称的写“未命名客户 · 03-04 21:42 · 录音”。
 *   不显示任何别的内容（不显示转写文字、名片照片、客户资料）。
 */
import { useMemo, useState } from "react";
import { KIND_LABEL } from "@/lib/local-queue/labels";
import { formatShortTime } from "@/lib/lead-title";
import type { DeletedEntry } from "@/lib/local-queue/types";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";
import { useDeviceQueue } from "./device-queue";
import { KeepTogether } from "../ui/keep-together";

/** 已删除的内容一行的文字（告知面板和“已删除的内容”页共用）。 */
export function deletedLine(entry: DeletedEntry): string {
  const time = formatShortTime(entry.capturedAt, entry.exhibitionTimeZone);
  if (entry.leadName?.trim()) return `${entry.leadName.trim()} · ${time}`;
  return `未命名客户 · ${time} · ${KIND_LABEL[entry.captureKind]}`;
}

/** 录音、名片照片读不出时的标题和说明：按丢的是哪一种写（Designer 2026-12-25）。 */
export function lostText(lost: DeletedEntry[]): { title: string; body: string } {
  const cards = lost.filter((entry) => entry.captureKind === "card").length;
  if (cards === 0)
    return {
      title: `${lost.length} 条录音读不出来了`,
      body: "这台手机没能保住这些录音，它们已经从手机上去掉，不能恢复。还记得内容的话，可以重新记一条。",
    };
  if (cards === lost.length)
    return {
      title: `${cards} 张名片照片读不出来了`,
      body: "这台手机没能保住这些名片照片，它们已经从手机上去掉，不能恢复。名片还在手边的话，可以重拍一张。",
    };
  return {
    title: `${lost.length} 条内容读不出来了`,
    body: "这台手机没能保住这些录音和名片照片，它们已经从手机上去掉，不能恢复。还记得内容的话，可以重新记一条。",
  };
}

export function DeletionNotice() {
  const queue = useDeviceQueue();
  const [closing, setClosing] = useState(false);
  const { lost, expired } = useMemo(() => {
    const sorted = [...queue.unnotified].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
    return {
      lost: sorted.filter((entry) => entry.reason === "storage_lost"),
      expired: sorted.filter((entry) => entry.reason !== "storage_lost"),
    };
  }, [queue.unnotified]);
  const showing = lost.length ? lost : expired;
  // 同步面板打开时不叠着弹（同时只有一个面板）。
  const open = showing.length > 0 && !queue.panelOpen && !closing;

  async function acknowledge() {
    setClosing(true);
    try {
      await queue.markNotified(showing.map((entry) => entry.itemId));
    } finally {
      setClosing(false);
    }
  }

  const { title, body } = lost.length
    ? lostText(lost)
    : {
        title: `${expired.length} 条内容已到期删除`,
        body: "它们在这台手机上到期还没上传，已经删除，不能恢复。",
      };

  return (
    <Sheet open={open} onClose={() => void acknowledge()} title={title} description={body}>
      <ul
        tabIndex={0}
        aria-label="删除的内容"
        className="m-0 mb-4 max-h-[min(40dvh,15rem)] list-none divide-y divide-line overflow-y-auto p-0"
      >
        {showing.map((entry) => (
          <li key={entry.itemId} className="py-2.5 text-body text-ink">
            <KeepTogether text={deletedLine(entry)} />
          </li>
        ))}
      </ul>
      <Button size="lg" block onClick={() => void acknowledge()}>
        知道了
      </Button>
    </Sheet>
  );
}

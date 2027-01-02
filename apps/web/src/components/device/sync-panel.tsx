"use client";

/**
 * 同步面板（样稿 05-02、17-05、20-01；states.md §1.1、§8、Designer Q6）：点顶部同步胶囊或横幅的
 * “立即同步”打开。逐条说明在哪一步、什么时候删除，按删除时间从早到晚排；只显示客户名称、时间和类型，
 * 不显示内容。
 *
 * - 被服务器明确拒绝的：标“无法上传”，多一行原因，行尾“放弃这条”（二次确认）；
 * - 被移除成员的：面板顶部一条红色横幅“有 N 条内容无法上传”，下面“放弃这 N 条”（二次确认）；
 * - 二次确认在同一个面板里换内容（§8“二次确认的共同规则”），进行中面板不能关闭。
 */
import { useEffect, useState } from "react";
import {
  byDeleteTime,
  earliestDelete,
  itemTitle,
  rejectReasonText,
  syncRow,
} from "@/lib/local-queue/labels";
import { deleteTimeLabel, phoneTimeZone } from "@/lib/local-queue/time";
import type { LocalItem } from "@/lib/local-queue/types";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { FloatingToast } from "../ui/floating-toast";
import { Sheet } from "../ui/sheet";
import { StatusChip, type StatusTone } from "../ui/status-chip";
import { useDeviceQueue } from "./device-queue";
import { KeepTogether } from "../ui/keep-together";

const TONE: Record<string, StatusTone> = {
  local: "local",
  processing: "processing",
  due: "due",
  fail: "failed",
};

type Confirm = { kind: "one"; item: LocalItem } | { kind: "blocked"; count: number } | null;

/** 每分钟刷新一次“今天 / 明天”和删除时间（提案 §5.4）。 */
export function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** 被移除成员横幅的正文（states.md §8 两种写法；“X”是存下时的团队名）。 */
export function blockedBody(items: LocalItem[], now: number): string {
  const first = items[0];
  const rejoined = first?.blocked?.rejoined ?? false;
  const team = first?.teamName ?? "";
  const at = earliestDelete(items, now);
  const when = at
    ? deleteTimeLabel(at, now, first.exhibitionTimeZone, phoneTimeZone()).replace(/ 删除/, "")
    : "";
  const head = rejoined
    ? `这些内容是你上次离开“${team}”团队之前存的，不能再进入团队。`
    : `你已不在“${team}”团队里，这些内容不能再进入该团队。`;
  return `${head}最早的一条 ${when} 删除。`;
}

export function SyncPanel() {
  const queue = useDeviceQueue();
  const now = useMinuteClock();
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const close = () => {
    setConfirm(null);
    setFailure(null);
    queue.closePanel();
  };
  const rows = byDeleteTime(queue.items, now);
  const blocked = rows.filter((item) => item.blocked);

  // 从首页横幅下的“放弃这 N 条”打开：直接显示二次确认（读一次就清掉，“先不放弃”回到列表）。
  const { panelIntent, consumePanelIntent } = queue;
  const blockedCount = blocked.length;
  useEffect(() => {
    if (panelIntent !== "discard_blocked") return;
    void Promise.resolve().then(() => {
      consumePanelIntent();
      if (blockedCount) setConfirm({ kind: "blocked", count: blockedCount });
    });
  }, [panelIntent, consumePanelIntent, blockedCount]);
  const context = { now, online: queue.online, inFlight: queue.inFlight };

  async function discardConfirmed() {
    if (!confirm) return;
    setBusy(true);
    setFailure(null);
    const result =
      confirm.kind === "one"
        ? await queue.discard((item) => item.id === confirm.item.id)
        : await queue.discard((item) => item.blocked !== null);
    setBusy(false);
    if (!result.ok) {
      setFailure(
        confirm.kind === "one"
          ? "没能放弃这条内容。请再试一次。"
          : `没能放弃这 ${result.remaining} 条内容。请再试一次。`,
      );
      if (confirm.kind === "blocked") setConfirm({ kind: "blocked", count: result.remaining });
      return;
    }
    setConfirm(null);
    // 放弃的是最后的内容：关掉面板，不留一个写着“都已上传”的空面板，提示条也不被面板盖住
    // （Designer PR #49 复核）。
    if (rows.length - result.deleted <= 0) queue.closePanel();
    setToast(`已放弃 ${result.deleted} 条内容`);
  }

  if (confirm) {
    const one = confirm.kind === "one";
    return (
      <Sheet
        open={queue.panelOpen}
        onClose={close}
        busy={busy}
        title={one ? "放弃这条内容？" : `放弃这 ${confirm.count} 条内容？`}
        description={
          one
            ? "这条内容无法上传，放弃后会从这台手机上立即删除，不能恢复。"
            : `这 ${confirm.count} 条内容无法上传，放弃后会从这台手机上立即删除，不能恢复。`
        }
      >
        {failure ? <Banner tone="alert" title={failure} className="mb-3" /> : null}
        <div className="grid gap-2">
          <Button
            variant="danger-solid"
            size="lg"
            block
            loading={busy}
            onClick={() => void discardConfirmed()}
          >
            {busy
              ? "正在放弃"
              : failure
                ? "再试一次"
                : one
                  ? "放弃这条"
                  : `放弃这 ${confirm.count} 条`}
          </Button>
          <Button variant="ghost" block onClick={() => setConfirm(null)}>
            先不放弃
          </Button>
        </div>
      </Sheet>
    );
  }

  return (
    <>
      <Sheet
        open={queue.panelOpen}
        onClose={close}
        title={rows.length ? `还有 ${rows.length} 条在这台手机上` : "这台手机上的内容都已上传"}
        description={
          rows.length
            ? "上传成功后会自动从手机删除。没上传的最多保留 30 天，到期自动删除。"
            : undefined
        }
      >
        {blocked.length ? (
          <Banner tone="alert" title={`有 ${blocked.length} 条内容无法上传`} className="mb-3">
            <KeepTogether text={blockedBody(blocked, now)} />
          </Banner>
        ) : null}
        {rows.length ? (
          <ul className="m-0 mb-4 list-none divide-y divide-line p-0">
            {rows.map((item) => {
              const row = syncRow(item, context);
              return (
                <li key={item.id} className="flex items-start justify-between gap-3 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="m-0 line-clamp-2 text-body font-semibold text-ink [overflow-wrap:anywhere]">
                      {itemTitle(item)}
                    </p>
                    <p className="m-0 mt-1 text-meta text-muted">
                      <KeepTogether text={row.detail} />
                    </p>
                    {item.state === "rejected" && !item.blocked ? (
                      <p className="m-0 mt-1 text-meta text-alert-ink">{rejectReasonText(item)}</p>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <StatusChip tone={TONE[row.chip.tone]} spinner={row.chip.spinner}>
                      {row.chip.text}
                    </StatusChip>
                    {item.state === "rejected" || item.blocked ? (
                      <button
                        type="button"
                        aria-label={`放弃这条：${itemTitle(item)}`}
                        onClick={() => setConfirm({ kind: "one", item })}
                        className="min-h-11 min-w-11 cursor-pointer bg-transparent px-1 text-meta font-semibold text-alert"
                      >
                        放弃这条
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
        <div className="grid gap-2">
          {blocked.length ? (
            <Button
              variant="danger"
              block
              onClick={() => setConfirm({ kind: "blocked", count: blocked.length })}
            >
              放弃这 {blocked.length} 条
            </Button>
          ) : null}
          {rows.some((item) => !item.blocked && item.state !== "rejected") ? (
            <Button
              size="lg"
              block
              loading={queue.counts.uploading}
              onClick={() => void queue.syncNow()}
            >
              {queue.counts.uploading ? "正在上传" : "立即同步"}
            </Button>
          ) : null}
        </div>
      </Sheet>
      <FloatingToast text={toast} onHide={() => setToast(null)} />
    </>
  );
}

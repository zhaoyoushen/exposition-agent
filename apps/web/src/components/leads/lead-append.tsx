"use client";

/**
 * 客户详情里的“补充一条”（录音、打字或拍名片；EA-07 / EA-08，PO Q4）：存进手机，联网后直接进这位客户的会话
 * 并自动整理，不经过待处理，在线和离线一样。存下时记下这位客户当时的名称，只用于删除后告知。
 *
 * 下面列出这台手机上还没传上去的、这位客户的内容；某一条传上去之后调用 `onUploaded`，页面重新读取记录。
 */
import { useEffect, useRef, useState } from "react";
import { itemMeta, listChip } from "@/lib/local-queue/labels";
import type { ItemTarget } from "@/lib/local-queue/types";
import { clearFlashNotice } from "@/lib/flash-notice";
import { useDeviceQueue } from "../device/device-queue";
import { useMinuteClock } from "../device/sync-panel";
import { CardCapture } from "../record/card-capture";
import {
  CaptureFlow,
  CARD_SAVED_FOR_LEAD_TEXT,
  NOT_RECORDED_NOTICE,
  NOT_RECORDED_TEXT,
  SAVED_FOR_LEAD_TEXT,
  type CaptureDone,
  type CaptureMode,
} from "../record/capture-flow";
import { useShell } from "../shell/shell-provider";
import { Button } from "../ui/button";
import { FloatingToast } from "../ui/floating-toast";
import { StatusChip, type StatusTone } from "../ui/status-chip";
import { durationLabel } from "@/lib/local-queue/time";

const TONE: Record<string, StatusTone> = {
  local: "local",
  processing: "processing",
  due: "due",
  fail: "failed",
};

export function LeadAppend({
  leadId,
  conversationId,
  leadName,
  exhibitionName,
  blocked,
  onUploaded,
}: {
  leadId: string;
  conversationId: string;
  leadName: string | null;
  exhibitionName: string;
  /** 草稿有没保存的修改时先不让补充（和原来的“保存补充”一致）。 */
  blocked: boolean;
  onUploaded: () => void;
}) {
  const { me } = useShell();
  const queue = useDeviceQueue();
  const now = useMinuteClock();
  const [mode, setMode] = useState<CaptureMode | null>(null);
  // `stays`：没录到、没能开始录，不自动消失，右侧“知道了”。
  const [toast, setToast] = useState<{ text: string; stays?: boolean } | null>(null);
  const hideToast = () => setToast(null);
  const [micError, setMicError] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);
  const cardFlow = me?.data_flow?.card ?? null;
  const target: ItemTarget = { kind: "lead", leadId, conversationId, leadName };
  const mine = queue.items.filter(
    (item) => item.target.kind === "lead" && item.target.leadId === leadId,
  );

  // 这位客户本机还没传完的条数变少了：有内容进了服务器，重新读取记录。
  const previous = useRef(mine.length);
  useEffect(() => {
    if (mine.length < previous.current) onUploaded();
    previous.current = mine.length;
  }, [mine.length, onUploaded]);

  function startVoice() {
    hideToast();
    setMode("voice");
  }

  /** 用户又存下了一条：换掉这一页的“没录到”，外壳里还没来得及显示的那一条也清掉。 */
  function showSaved(text: string) {
    clearFlashNotice(NOT_RECORDED_NOTICE);
    setToast({ text });
  }

  function done(result: CaptureDone) {
    setMode(null);
    if (result.kind === "mic_error") {
      setMicError(true);
      return;
    }
    if (result.kind === "not_recorded")
      setToast({ text: NOT_RECORDED_TEXT[result.why], stays: true });
    if (result.kind !== "saved") return;
    setMicError(false);
    showSaved(
      result.interrupted && result.durationMs !== null
        ? `录音被打断，已存下 ${durationLabel(result.durationMs)}。`
        : SAVED_FOR_LEAD_TEXT,
    );
  }

  return (
    <div className="mt-4 grid gap-2">
      <p className="m-0 text-body font-semibold text-ink">补充一条</p>
      <div className={cardFlow ? "grid grid-cols-3 gap-2" : "grid grid-cols-2 gap-2"}>
        <Button variant="secondary" disabled={blocked} onClick={startVoice}>
          录音
        </Button>
        <Button variant="secondary" disabled={blocked} onClick={() => setMode("text")}>
          打字
        </Button>
        {cardFlow ? (
          <Button
            variant="secondary"
            disabled={blocked}
            onClick={() => setCardOpen(true)}
            className="px-2 whitespace-nowrap"
          >
            拍名片
          </Button>
        ) : null}
      </div>
      {blocked ? (
        <p className="m-0 text-meta text-muted">请先保存正在编辑的草稿，再补充。</p>
      ) : (
        <p className="m-0 text-meta text-muted">存到手机后自动上传，补充给这位客户，不用等。</p>
      )}
      {micError ? (
        <p role="alert" className="m-0 text-meta text-alert-ink">
          {`浏览器不让用麦克风。${cardFlow ? "可以先打字或拍名片。" : "可以先打字。"}要录音，请在浏览器的网站设置里允许使用麦克风。`}
        </p>
      ) : null}
      {mine.length ? (
        <ul className="m-0 list-none divide-y divide-line rounded-md border border-line p-0">
          {mine.map((item) => {
            const chip = listChip(item, { now, online: queue.online, inFlight: queue.inFlight });
            return (
              <li key={item.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="text-meta text-muted">{itemMeta(item, now)}</span>
                <StatusChip tone={TONE[chip.tone]} spinner={chip.spinner}>
                  {chip.text}
                </StatusChip>
              </li>
            );
          })}
        </ul>
      ) : null}
      <CaptureFlow
        mode={mode}
        target={target}
        exhibitionName={exhibitionName}
        userId={me?.user_id ?? ""}
        dataFlow={me?.data_flow ?? null}
        online={queue.online}
        onDone={done}
      />
      {cardFlow ? (
        <CardCapture
          open={cardOpen}
          dataFlow={me?.data_flow ?? null}
          target={target}
          onClose={() => setCardOpen(false)}
          onSaved={() => {
            setCardOpen(false);
            showSaved(CARD_SAVED_FOR_LEAD_TEXT);
          }}
        />
      ) : null}
      <FloatingToast
        text={toast?.text ?? null}
        stays={toast?.stays}
        action={toast?.stays ? { label: "知道了", onClick: hideToast } : undefined}
        onHide={hideToast}
      />
    </div>
  );
}

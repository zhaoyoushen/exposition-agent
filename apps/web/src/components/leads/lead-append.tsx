"use client";

/**
 * 客户详情里的“补充一条”（录音、打字或拍名片；EA-07 / EA-08，PO Q4）：存进手机，联网后直接进这位客户的会话
 * 并自动整理，不经过待处理，在线和离线一样。存下时记下这位客户当时的名称，只用于删除后告知。
 *
 * 分成两部分，状态都在 `useLeadAppend` 里，由客户页的 `Editor` 拿着（EA-DEVICE-07）：
 * - `LeadAppend`：标题、按钮、说明和还没传上去的内容，在页面里；
 * - `LeadAppendLayer`：打字屏、录音屏、拍名片面板和提示条，放在页面**外面**。
 * 整理结果到了，客户页会整块换掉（没草稿 ↔ 核对页，核对页的 key 是草稿编号）。采集界面放在里面就会跟着
 * 卸载：打的字没了，录音被停下；“已存到手机”也会在关掉的同时消失。
 *
 * .NET 类比：hook 像一个由页面持有的 ViewModel，两个组件是绑定它的两块视图；不同的是它没有自己的生命周期，
 * 状态属于调用它的组件，那个组件卸载才没有。
 */
import { useEffect, useRef, useState } from "react";
import { itemMeta, listChip } from "@/lib/local-queue/labels";
import type { ItemTarget, LocalItem } from "@/lib/local-queue/types";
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

export type LeadAppendState = {
  /** 正在打字、录音，或都没有。 */
  mode: CaptureMode | null;
  cardOpen: boolean;
  /** `stays`：没录到、没能开始录，不自动消失，右侧“知道了”。 */
  toast: { text: string; stays?: boolean } | null;
  micError: boolean;
  /** 这位客户在这台手机上还没传完的内容。 */
  mine: LocalItem[];
  /** 现在有没有开着（打字、录音、拍名片）。点的那一刻就准，不等重新渲染。 */
  isOpen: () => boolean;
  startVoice: () => void;
  startText: () => void;
  openCard: () => void;
  closeCard: () => void;
  cardSaved: () => void;
  done: (result: CaptureDone) => void;
  hideToast: () => void;
};

/**
 * “补充一条”的状态。由不会被整理结果换掉的组件调用，两部分界面都从这里取。
 * 副作用：本机没传完的条数变少时调用 `onUploaded`。
 */
export function useLeadAppend({
  leadId,
  mayOpen = () => true,
  onUploaded,
}: {
  leadId: string;
  /** 打开之前问一次：正在确认时返回 false，什么都不打开。 */
  mayOpen?: () => boolean;
  onUploaded: () => void;
}): LeadAppendState {
  const queue = useDeviceQueue();
  const [mode, setMode] = useState<CaptureMode | null>(null);
  const [toast, setToast] = useState<LeadAppendState["toast"]>(null);
  const [micError, setMicError] = useState(false);
  const [cardOpen, setCardOpen] = useState(false);
  const open = useRef({ capture: false, card: false });
  const hideToast = () => setToast(null);
  const mine = queue.items.filter(
    (item) => item.target.kind === "lead" && item.target.leadId === leadId,
  );

  // 这位客户本机还没传完的条数变少了：有内容进了服务器，重新读取记录。
  const previous = useRef(mine.length);
  useEffect(() => {
    if (mine.length < previous.current) onUploaded();
    previous.current = mine.length;
  }, [mine.length, onUploaded]);

  /** 用户又存下了一条：换掉这一页的“没录到”，外壳里还没来得及显示的那一条也清掉。 */
  function showSaved(text: string) {
    clearFlashNotice(NOT_RECORDED_NOTICE);
    setToast({ text });
  }

  function start(next: CaptureMode) {
    if (!mayOpen()) return;
    open.current.capture = true;
    if (next === "voice") hideToast();
    setMode(next);
  }

  function setCard(next: boolean) {
    if (next && !mayOpen()) return;
    open.current.card = next;
    setCardOpen(next);
  }

  function done(result: CaptureDone) {
    open.current.capture = false;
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

  return {
    mode,
    cardOpen,
    toast,
    micError,
    mine,
    isOpen: () => open.current.capture || open.current.card,
    startVoice: () => start("voice"),
    startText: () => start("text"),
    openCard: () => setCard(true),
    closeCard: () => setCard(false),
    cardSaved: () => {
      setCard(false);
      showSaved(CARD_SAVED_FOR_LEAD_TEXT);
    },
    done,
    hideToast,
  };
}

/** 页面里的部分：整理结果到了可以随页面一起换掉，自己不存任何状态。 */
export function LeadAppend({
  append,
  blocked,
  leaving = false,
}: {
  append: LeadAppendState;
  /** 草稿有没保存的修改时先不让补充（和原来的“保存补充”一致）。 */
  blocked: boolean;
  /** 正在确认，成功就离开这一页：三个按钮都不能点，说明文字不变。 */
  leaving?: boolean;
}) {
  const { me } = useShell();
  const queue = useDeviceQueue();
  const now = useMinuteClock();
  const cardFlow = me?.data_flow?.card ?? null;
  const { micError, mine } = append;

  return (
    <div className="mt-4 grid gap-2">
      <p className="m-0 text-body font-semibold text-ink">补充一条</p>
      <div className={cardFlow ? "grid grid-cols-3 gap-2" : "grid grid-cols-2 gap-2"}>
        <Button variant="secondary" disabled={blocked || leaving} onClick={append.startVoice}>
          录音
        </Button>
        <Button variant="secondary" disabled={blocked || leaving} onClick={append.startText}>
          打字
        </Button>
        {cardFlow ? (
          <Button
            variant="secondary"
            disabled={blocked || leaving}
            onClick={append.openCard}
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
    </div>
  );
}

/**
 * 采集界面和提示条：放在客户页外面、位置固定，页面怎么换都不卸载。
 * 在页面骨架（AppPage）外面，字体、行高、文字颜色要自己带上（和 `UnsavedCaptureHost` 一样）。
 */
export function LeadAppendLayer({
  append,
  leadId,
  conversationId,
  leadName,
  exhibitionName,
}: {
  append: LeadAppendState;
  leadId: string;
  conversationId: string;
  leadName: string | null;
  exhibitionName: string;
}) {
  const { me } = useShell();
  const queue = useDeviceQueue();
  const target: ItemTarget = { kind: "lead", leadId, conversationId, leadName };
  const { toast } = append;

  // 面板开着时服务器关掉了名片识别：面板跟着没有，不会再有人报“关掉了”。这里补报，不然一直算开着，
  // 之后点“确认客户资料”没有反应。
  const cardAvailable = Boolean(me?.data_flow?.card);
  useEffect(() => {
    if (append.cardOpen && !cardAvailable) append.closeCard();
  });

  return (
    <div className="contents font-sans text-body text-ink">
      <CaptureFlow
        mode={append.mode}
        target={target}
        exhibitionName={exhibitionName}
        userId={me?.user_id ?? ""}
        dataFlow={me?.data_flow ?? null}
        online={queue.online}
        onDone={append.done}
      />
      {me?.data_flow?.card ? (
        <CardCapture
          open={append.cardOpen}
          dataFlow={me.data_flow}
          target={target}
          onClose={append.closeCard}
          onSaved={append.cardSaved}
        />
      ) : null}
      <FloatingToast
        text={toast?.text ?? null}
        stays={toast?.stays}
        action={toast?.stays ? { label: "知道了", onClick: append.hideToast } : undefined}
        onHide={append.hideToast}
      />
    </div>
  );
}

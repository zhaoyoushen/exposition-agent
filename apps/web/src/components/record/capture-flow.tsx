"use client";

/**
 * 记一条：全屏录音或打字，存进手机后回到原页面（EA-17；样稿 02、08；states.md §1、§1.2）。
 *
 * 记录首页和客户详情的“补充一条”都用它：`target` 决定存下的内容进待处理还是直接进这位客户
 * （PO Q4）。存下之前不碰网络，所以离线也能记；存进手机后同步引擎在后台上传。
 *
 * 录音之前先过一道数据去向说明（第一次录音、或说明键变了时，§1.2）：点“知道了，开始录音”才开始；
 * “先不录”、Esc、点遮罩都不录。离线时说明不挡住录音（离线又没看过时弹兜底写法）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { dataUseNotice, type DataFlow } from "@/content/data-use-notice";
import { getMeta, setMeta } from "@/lib/local-queue/store";
import { noticeSeenKey } from "@/lib/sign-out";
import type { ItemTarget, LocalItem } from "@/lib/local-queue/types";
import { checkRecordText, overLimitMessage, textLength } from "@/lib/text-limit";
import { useDeviceQueue } from "../device/device-queue";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { Sheet } from "../ui/sheet";
import { useRecorder, type MicError, type RecorderResult } from "./use-recorder";

export type CaptureMode = "voice" | "text";

export type CaptureDone =
  | { kind: "saved"; item: LocalItem; interrupted: boolean; durationMs: number | null }
  | { kind: "cancelled" }
  | { kind: "mic_error"; error: MicError };

/** 录音屏内部的结果：写入失败面板上点了“改为打字记下要点”，由 CaptureFlow 换成打字屏，不交给调用方。 */
type RecordingDone = CaptureDone | { kind: "switch_to_text" };

const noticeKey = noticeSeenKey;

/** 说明还要不要弹：手机上存的说明键和当前的不同就弹（架构师 E2）。 */
export async function noticeNeeded(userId: string, flow: DataFlow | null): Promise<boolean> {
  const seen = await getMeta<string>(noticeKey(userId)).catch(() => null);
  return seen !== dataUseNotice(flow).key;
}

export function DataUseNoticeBody({ flow }: { flow: DataFlow | null }) {
  const notice = dataUseNotice(flow);
  return (
    <div className="grid gap-3 text-body text-ink">
      <p className="m-0 font-semibold">{notice.usage}</p>
      {notice.paragraphs.map((text) => (
        <p key={text} className="m-0">
          {text}
        </p>
      ))}
    </div>
  );
}

/** 用户点了“知道了”：记下这一版的说明键。 */
export function rememberNotice(userId: string, flow: DataFlow | null): void {
  void setMeta(noticeKey(userId), dataUseNotice(flow).key).catch(() => undefined);
}

const NOTICE_ACTIONS = {
  voice: { accept: "知道了，开始录音", decline: "先不录" },
  card: { accept: "知道了，继续", decline: "先不拍" },
};

export function DataUseSheet({
  open,
  before = "voice",
  flow,
  onAccept,
  onDecline,
}: {
  open: boolean;
  /** 录音前还是拍名片前弹的：只影响两个按钮的字。 */
  before?: keyof typeof NOTICE_ACTIONS;
  flow: DataFlow | null;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const notice = dataUseNotice(flow);
  return (
    <Sheet open={open} onClose={onDecline} title={notice.title} hideClose>
      <div tabIndex={0} className="mb-3 max-h-[calc(85dvh-14rem)] overflow-y-auto">
        <DataUseNoticeBody flow={flow} />
      </div>
      <div className="grid gap-2 border-t border-line pt-3">
        <Button size="lg" block onClick={onAccept}>
          {NOTICE_ACTIONS[before].accept}
        </Button>
        <Button variant="ghost" block onClick={onDecline}>
          {NOTICE_ACTIONS[before].decline}
        </Button>
      </div>
    </Sheet>
  );
}

function clock(ms: number): string {
  const total = Math.floor(ms / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function targetLabel(target: ItemTarget): string {
  return target.kind === "lead" ? `补充给 ${target.leadName || "这位客户"}` : "新客户";
}

const GUIDE_TAGS = ["公司和人", "国家城市", "要什么产品", "数量价格", "交期", "下一步"];

function RecordingScreen({
  exhibitionName,
  target,
  captureGroupId,
  onDone,
}: {
  exhibitionName: string;
  target: ItemTarget;
  captureGroupId: string | null;
  onDone: (done: RecordingDone) => void;
}) {
  const queue = useDeviceQueue();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // 写入失败面板上点了哪个按钮、还没有结果：这期间面板不消失（Designer 2026-12-25）。
  const [resolving, setResolving] = useState<"retry" | "text" | null>(null);
  const recorder = useRecorder({
    getContext: () => queue.captureContext(target, captureGroupId),
    onSaved: (result: RecorderResult) => {
      queue.kick();
      onDone({
        kind: "saved",
        item: result.item,
        interrupted: result.reason === "interrupted",
        durationMs: result.durationMs,
      });
    },
  });
  const { start, phase, error } = recorder;

  // 只在打开时开始一次。开发模式（React StrictMode）会把挂载的 effect 跑两遍，
  // 不拦住会开两个 MediaRecorder、写出两份草稿；ref 在这两遍之间保留。
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (error) onDone({ kind: "mic_error", error });
  }, [error, onDone]);

  const remaining = 180_000 - recorder.elapsed;
  const saving = phase === "saving";
  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="正在录音"
      className="fixed inset-0 z-40 flex flex-col bg-ink px-4 pt-[calc(env(safe-area-inset-top)+1rem)] pb-[calc(env(safe-area-inset-bottom)+1rem)] text-white"
    >
      <p className="m-0 text-meta text-white/80">
        <span className="font-semibold text-white">正在录音</span> · {exhibitionName}
      </p>
      <div className="flex flex-1 flex-col items-center justify-center gap-3 text-center">
        <p aria-live="off" className="m-0 font-num text-timer font-bold tabular-nums">
          {clock(recorder.elapsed)}
        </p>
        <p className="m-0 text-meta text-white/80">最长 3 分钟，到时自动停止并保存</p>
        <div aria-hidden="true" className="h-2 w-48 overflow-hidden rounded-full bg-white/20">
          <div
            className="h-full rounded-full bg-booth-tint transition-[width]"
            style={{ width: `${Math.round(recorder.level * 100)}%` }}
          />
        </div>
        {recorder.silentFor >= 5000 ? (
          <p role="status" className="m-0 max-w-xs rounded-md bg-white/10 px-3 py-2 text-meta">
            没听到声音。请靠近手机说话，或检查是否连着耳机。还在录。
          </p>
        ) : null}
        {remaining <= 10_000 && phase === "recording" ? (
          <p role="status" className="m-0 max-w-xs text-meta text-signal">
            还剩 10 秒，到时自动停止并保存。要说的还多？停下后可以在这位客户下“补充一条”。
          </p>
        ) : null}
        <div className="hidden flex-wrap justify-center gap-2 [@media(min-height:700px)]:flex">
          <p className="m-0 w-full text-meta text-white/80">知道多少说多少，没问到的不用编</p>
          {GUIDE_TAGS.map((tag) => (
            <span key={tag} className="rounded-full bg-white/10 px-2.5 py-1 text-label">
              {tag}
            </span>
          ))}
        </div>
      </div>
      <div className="grid justify-items-center gap-3">
        <p className="m-0 text-meta text-white/80">
          记到：<span className="font-semibold text-white">{targetLabel(target)}</span>
        </p>
        <button
          type="button"
          onClick={() => recorder.stop("done")}
          disabled={phase !== "recording"}
          aria-busy={saving || undefined}
          className={cx(
            "grid size-24 cursor-pointer place-items-center rounded-full bg-alert text-body font-bold text-white disabled:cursor-default",
            focusRing,
          )}
        >
          {saving ? "正在存…" : phase === "requesting" ? "请稍候" : "说完了"}
        </button>
        <button
          type="button"
          onClick={() => setConfirmDiscard(true)}
          disabled={saving}
          className={cx(
            "min-h-11 cursor-pointer bg-transparent px-3 text-meta text-white/80 underline",
            focusRing,
          )}
        >
          放弃这段录音
        </button>
        {saving ? (
          <p role="status" className="m-0 text-meta text-white/80">
            正在存到手机…
          </p>
        ) : null}
      </div>
      <Sheet
        open={confirmDiscard}
        onClose={() => setConfirmDiscard(false)}
        title="放弃这段录音？"
        description="这段录音会被删除，不能恢复。"
      >
        <div className="grid gap-2">
          <Button
            variant="danger-solid"
            size="lg"
            block
            onClick={async () => {
              const draftId = await recorder.discard();
              if (draftId) await queue.discard((item) => item.id === draftId);
              onDone({ kind: "cancelled" });
            }}
          >
            放弃这段录音
          </Button>
          <Button variant="ghost" block onClick={() => setConfirmDiscard(false)}>
            继续录
          </Button>
        </div>
      </Sheet>
      <Sheet
        open={phase === "write_failed" || resolving !== null}
        busy={resolving !== null}
        onClose={() => undefined}
        title="这段录音没存进手机"
        description="手机存储写入失败，录音还在这一页上。请先别关掉页面。"
        alert
        hideClose
      >
        <div className="grid gap-2">
          <Button
            size="lg"
            block
            loading={resolving === "retry"}
            onClick={async () => {
              setResolving("retry");
              await recorder.retrySave();
              setResolving(null);
            }}
          >
            再存一次
          </Button>
          <Button
            variant="secondary"
            block
            loading={resolving === "text"}
            onClick={async () => {
              setResolving("text");
              // 没存成的录音不留半截：边录边写时可能已经写进去几块，删掉，免得下次打开当成“被打断的录音”。
              // 存储还坏着时删除也会失败，忽略——打字屏照样打开，打的字存不进时那里会提示。
              const draftId = await recorder.discard().catch(() => null);
              if (draftId) {
                await queue.discard((item) => item.id === draftId).catch(() => undefined);
              }
              onDone({ kind: "switch_to_text" });
            }}
          >
            改为打字记下要点
          </Button>
        </div>
      </Sheet>
    </div>
  );
}

function TypingScreen({
  target,
  captureGroupId,
  replaceItemId,
  onDone,
}: {
  target: ItemTarget;
  captureGroupId: string | null;
  /** “改为打字”：打的字代替这条录音（首次保存时间不变）。 */
  replaceItemId?: string;
  onDone: (done: CaptureDone) => void;
}) {
  const queue = useDeviceQueue();
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const check = checkRecordText(text);
  const over = !check.ok && check.reason === "too_long" ? check.over : 0;

  async function save() {
    if (!check.ok || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      if (replaceItemId) {
        await queue.replaceWithText(replaceItemId, text);
        onDone({ kind: "cancelled" });
        return;
      }
      const item = await queue.saveTyped(text, target, captureGroupId);
      onDone({ kind: "saved", item, interrupted: false, durationMs: null });
    } catch {
      setFailed(true);
      setSaving(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="typing-title"
      className="fixed inset-0 z-40 flex flex-col bg-paper px-4 pt-[calc(env(safe-area-inset-top)+0.75rem)] pb-[calc(env(safe-area-inset-bottom)+0.75rem)]"
    >
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          aria-label="关闭"
          onClick={() => {
            // 写了字再关会丢掉这段文字，先问一句；没写字直接关（Designer PR #49 复核第 5 处）。
            if (text.trim()) setConfirmClose(true);
            else onDone({ kind: "cancelled" });
          }}
        >
          ✕
        </Button>
        <h1 id="typing-title" className="m-0 flex-1 text-title font-bold">
          打字记录
        </h1>
        <Button loading={saving} disabled={!check.ok} onClick={() => void save()}>
          {saving ? "正在存" : "存下来"}
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="m-0 mt-2 text-meta text-alert-ink">
          没存进手机。手机存储写入失败，文字还在这一页上，请再存一次。
        </p>
      ) : null}
      <label htmlFor="typing-text" className="sr-only">
        记录内容
      </label>
      <textarea
        id="typing-text"
        autoFocus
        value={text}
        onChange={(event) => setText(event.target.value)}
        aria-describedby="typing-count"
        className="mt-3 min-h-0 w-full flex-1 resize-none rounded-md border border-line-strong bg-surface p-3 text-body text-ink"
      />
      <div className="mt-2 flex items-center justify-between gap-2 text-meta">
        <span className="text-ink-2">
          记到：<span className="font-semibold text-ink">{targetLabel(target)}</span>
        </span>
        <span
          id="typing-count"
          className={cx(
            "font-num tabular-nums",
            over ? "font-semibold text-alert-ink" : "text-muted",
          )}
        >
          {textLength(text)} 字
        </span>
      </div>
      {over ? (
        <p role="alert" className="m-0 mt-1 text-meta text-alert-ink">
          {overLimitMessage(over)}
        </p>
      ) : null}
      <Sheet
        open={confirmClose}
        onClose={() => setConfirmClose(false)}
        title="放弃这段文字？"
        description="写好的内容不会保存。"
      >
        <div className="grid gap-2">
          <Button
            variant="danger-solid"
            size="lg"
            block
            onClick={() => onDone({ kind: "cancelled" })}
          >
            放弃
          </Button>
          <Button variant="ghost" block onClick={() => setConfirmClose(false)}>
            继续写
          </Button>
        </div>
      </Sheet>
    </div>
  );
}

/**
 * 记一条的总入口。`mode` 为 null 时什么都不显示；录音前按需显示数据去向说明。
 */
export function CaptureFlow({
  mode,
  target,
  exhibitionName,
  userId,
  dataFlow,
  online,
  onDone,
  replaceItemId,
  captureGroupId = null,
}: {
  replaceItemId?: string;
  /** 从名片的 06-02 进来时，这一条和那张名片同一组（EA-09）。 */
  captureGroupId?: string | null;
  mode: CaptureMode | null;
  target: ItemTarget;
  exhibitionName: string;
  userId: string;
  dataFlow: DataFlow | null;
  online: boolean;
  onDone: (done: CaptureDone) => void;
}) {
  const [stage, setStage] = useState<"checking" | "notice" | "capturing">("checking");
  // 录音没存进手机、改为打字：同一个入口里换成打字屏（目标不变），调用方不用知道。
  const [switchedToText, setSwitchedToText] = useState(false);

  useEffect(() => {
    if (mode !== "voice") return;
    let active = true;
    void noticeNeeded(userId, dataFlow).then((needed) => {
      if (active) setStage(needed ? "notice" : "capturing");
    });
    return () => {
      active = false;
      setStage("checking");
    };
  }, [mode, userId, dataFlow]);

  const finish = useCallback(
    (done: CaptureDone) => {
      setSwitchedToText(false);
      onDone(done);
    },
    [onDone],
  );
  const finishRecording = useCallback(
    (done: RecordingDone) => {
      if (done.kind === "switch_to_text") setSwitchedToText(true);
      else finish(done);
    },
    [finish],
  );

  if (mode === "text" || (mode === "voice" && switchedToText))
    return (
      <TypingScreen
        target={target}
        captureGroupId={captureGroupId}
        replaceItemId={replaceItemId}
        onDone={finish}
      />
    );
  if (mode !== "voice") return null;
  return (
    <>
      <DataUseSheet
        open={stage === "notice"}
        flow={online || dataFlow ? dataFlow : null}
        onAccept={() => {
          rememberNotice(userId, dataFlow);
          setStage("capturing");
        }}
        onDecline={() => finish({ kind: "cancelled" })}
      />
      {stage === "capturing" ? (
        <RecordingScreen
          exhibitionName={exhibitionName}
          target={target}
          captureGroupId={captureGroupId}
          onDone={finishRecording}
        />
      ) : null}
    </>
  );
}

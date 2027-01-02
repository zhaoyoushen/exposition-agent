"use client";

/**
 * 记一条：全屏录音或打字，存进手机后回到原页面（EA-17；样稿 02、08；states.md §1、§1.2）。
 *
 * 记录首页和客户详情的“补充一条”都用它：`target` 决定存下的内容进待处理还是直接进这位客户
 * （PO Q4）。存下之前不碰网络，所以离线也能记；存进手机后同步引擎在后台上传。
 *
 * 录音之前先过一道数据去向说明（第一次录音、或说明键变了时，§1.2）：点“知道了，开始录音”才开始；
 * “先不录”、Esc、点遮罩都不录。离线时说明不挡住录音（离线又没看过时弹兜底写法）。
 *
 * 录音写入手机失败时，这里把它交给 `unsaved-capture.ts` 就结束：面板、再存、改为打字都在外壳里的
 * `UnsavedCaptureHost`，这一页怎么离开录音都不丢。之后存成了，当时在屏幕上的 `CaptureFlow` 再收到
 * 一次 `onDone({ kind: "saved" })`，照常出“已存到手机”。打的字没存成也一样交出去。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { dataUseNotice, type DataFlow } from "@/content/data-use-notice";
import { getMeta, setMeta } from "@/lib/local-queue/store";
import { clearFlashNotice, showFlashNotice } from "@/lib/flash-notice";
import { noticeSeenKey } from "@/lib/sign-out";
import type { ItemTarget, LocalItem } from "@/lib/local-queue/types";
import {
  getUnsaved,
  holdUnsaved,
  onUnsavedSaved,
  useKeepPage,
} from "@/lib/local-queue/unsaved-capture";
import { checkRecordText, overLimitMessage, textLength } from "@/lib/text-limit";
import { useDeviceQueue } from "../device/device-queue";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { Sheet } from "../ui/sheet";
import { stayOnBack, useBackAttempt } from "../ui/use-stay-on-back";
import { guardBack } from "./guard-back";
import {
  useRecorder,
  type MicError,
  type NotRecorded,
  type RecorderPhase,
  type RecorderResult,
} from "./use-recorder";

export type CaptureMode = "voice" | "text";

export type CaptureDone =
  | { kind: "saved"; item: LocalItem; interrupted: boolean; durationMs: number | null }
  | { kind: "cancelled" }
  /** 没有开始录，或一点声音都没录到。由这一页显示 `NOT_RECORDED_TEXT`。 */
  | { kind: "not_recorded"; why: NotRecorded }
  | { kind: "mic_error"; error: MicError };

/** 存进手机以后的提示：没有客户的，和给这位客户补充的。 */
export const SAVED_TEXT = "已存到手机，可以接待下一位了。";
export const SAVED_FOR_LEAD_TEXT = "已存到手机，联网后自动补充给这位客户。";
export const CARD_SAVED_FOR_LEAD_TEXT = "名片已存到手机，识别后补充给这位客户。";

/**
 * 没有录音时的提示（Designer 2027-01-02）：和“录音被打断”同一种提示条，不自动消失，右侧“知道了”。
 * 不能写客户名、展会名：离开录音屏以后才知道没录到时，提示条可能出现在别的页面上。
 */
export const NOT_RECORDED_TEXT: Record<NotRecorded, string> = {
  empty: "刚才那段没录到，没有存下。请再录一次，或打字记录。",
  not_started: "没能开始录音。请再试一次，也可以先打字。",
};
/** 外壳提示条里“没录到”那一条的名字，用来只清掉它。 */
export const NOT_RECORDED_NOTICE = "not-recorded";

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

/**
 * 录音界面的样子（样稿 02、08），不管录音本身。正在录音时由 `RecordingScreen` 用；录音没存进手机时
 * `UnsavedCaptureHost` 用它当面板的背景，只给时长，按钮都点不动。
 */
export function RecordingView({
  exhibitionName,
  target,
  elapsed,
  level = 0,
  silentFor = 0,
  phase = "idle",
  onStop,
  onDiscard,
  children,
}: {
  exhibitionName: string;
  target: ItemTarget;
  elapsed: number;
  level?: number;
  silentFor?: number;
  phase?: RecorderPhase;
  onStop?: () => void;
  onDiscard?: () => void;
  children?: ReactNode;
}) {
  const remaining = 180_000 - elapsed;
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
          {clock(elapsed)}
        </p>
        <p className="m-0 text-meta text-white/80">最长 3 分钟，到时自动停止并保存</p>
        <div aria-hidden="true" className="h-2 w-48 overflow-hidden rounded-full bg-white/20">
          <div
            className="h-full rounded-full bg-booth-tint transition-[width]"
            style={{ width: `${Math.round(level * 100)}%` }}
          />
        </div>
        {silentFor >= 5000 ? (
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
          onClick={onStop}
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
          onClick={onDiscard}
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
      {children}
    </div>
  );
}

function RecordingScreen({
  exhibitionName,
  target,
  captureGroupId,
  onDone,
}: {
  exhibitionName: string;
  target: ItemTarget;
  captureGroupId: string | null;
  onDone: (done: CaptureDone) => void;
}) {
  const queue = useDeviceQueue();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // 开始录音时所在的页面：没存成时要带回这里，那时用户可能已经离开。
  const path = useRef("");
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
    onWriteFailed: ({ reason, ...failed }) => {
      holdUnsaved({
        kind: "voice",
        ...failed,
        interrupted: reason === "interrupted",
        path: path.current,
        exhibitionName,
        typed: null,
      });
      onDone({ kind: "cancelled" });
    },
    onNotRecorded: (why, left) => {
      // 录音屏还在：由这一页自己说。已经离开了才交给外壳的提示条；两边都说会叠在同一个位置。
      if (!left) onDone({ kind: "not_recorded", why });
      else
        showFlashNotice({ key: NOT_RECORDED_NOTICE, text: NOT_RECORDED_TEXT[why], sticky: true });
    },
  });
  const { start, phase, error } = recorder;

  // 只在打开时开始一次。开发模式（React StrictMode）会把挂载的 effect 跑两遍，
  // 不拦住会开两个 MediaRecorder、写出两份草稿；ref 在这两遍之间保留。
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    // 还有一段没存进手机：不管这一屏是怎么打开的，都不能再开始新的录音，先处理那一段。
    if (getUnsaved().length) {
      onDone({ kind: "cancelled" });
      return;
    }
    path.current = window.location.pathname + window.location.search;
    clearFlashNotice(NOT_RECORDED_NOTICE);
    void start();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (error) onDone({ kind: "mic_error", error });
  }, [error, onDone]);

  return (
    <RecordingView
      exhibitionName={exhibitionName}
      target={target}
      elapsed={recorder.elapsed}
      level={recorder.level}
      silentFor={recorder.silentFor}
      phase={phase}
      onStop={() => recorder.stop("done")}
      onDiscard={() => setConfirmDiscard(true)}
    >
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
    </RecordingView>
  );
}

/** 外壳里的打字屏（`UnsavedCaptureHost`）：内容由应用保管，这个界面不自己决定去哪。 */
export type HeldTyping = {
  /** 上次没存成的文字，一打开就在框里，并显示失败那一行；没有失败过是 null。 */
  failedText: string | null;
  /** 后面还有没存进手机的录音或名片照片时写“录音还在。”“照片还在。”，接在 ✕ 的确认后面；没有是空串。 */
  stillKept: string;
  /** 存下来；失败时抛出。 */
  save: (text: string) => Promise<void>;
  /** 存失败时和之后每次修改时调用。 */
  keep: (text: string) => void;
  /** 点 ✕（有字时确认放弃之后）。 */
  leave: () => void;
};

export function TypingScreen({
  target,
  captureGroupId = null,
  replaces,
  held,
  onDone = () => undefined,
}: {
  target: ItemTarget;
  captureGroupId?: string | null;
  /** “改为打字”：打的字代替这一条，存成新的一条。 */
  replaces?: LocalItem;
  /** 给了它就不会调用 `onDone`。 */
  held?: HeldTyping;
  onDone?: (done: CaptureDone) => void;
}) {
  const queue = useDeviceQueue();
  // 只在挂载时读一次：之后框里的字才是最新的，`keep` 跟着它走。
  const [startedFailed] = useState(() => (held?.failedText ?? null) !== null);
  const [text, setText] = useState(() => held?.failedText ?? "");
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(startedFailed);
  // 存的途中还能接着打字、也可能已经离开这一页：失败时要交出去的是最后的字，和打字时所在的页面。
  const latest = useRef(text);
  const path = useRef("");
  useEffect(() => {
    path.current = window.location.pathname + window.location.search;
  }, []);
  // 失败过一次以后，每次修改都要记住。
  const everFailed = useRef(startedFailed);
  const [confirmClose, setConfirmClose] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  /** 问“放弃这段文字？”之前的光标（选区的两头）。 */
  const caret = useRef<[number, number]>([0, 0]);
  const check = checkRecordText(text);
  const over = !check.ok && check.reason === "too_long" ? check.over : 0;

  async function save() {
    if (!check.ok || saving) return;
    setSaving(true);
    setFailed(false);
    try {
      if (held) {
        await held.save(text);
        return;
      }
      if (replaces) {
        await queue.replaceWithText(replaces, text);
        onDone({ kind: "cancelled" });
        return;
      }
      const item = await queue.saveTyped(text, target, captureGroupId);
      onDone({ kind: "saved", item, interrupted: false, durationMs: null });
    } catch {
      if (!held && handOver()) return;
      everFailed.current = true;
      held?.keep(latest.current);
      setFailed(true);
      setSaving(false);
    }
  }

  /** 没存成的文字交给应用保管，由外壳里同样的打字屏接着显示；没有当前展会时交不出去，留在这里。 */
  function handOver(): boolean {
    // 要代替的那一条这时可能已经传上去、不在手机上了，所以用打开时的那一份。
    const context = replaces ?? queue.captureContext(target, captureGroupId);
    if (!context) return false;
    const { ownerUserId, teamId, teamName, membershipEpoch, exhibitionId, exhibitionTimeZone } =
      context;
    holdUnsaved({
      kind: "text",
      context: {
        ownerUserId,
        teamId,
        teamName,
        membershipEpoch,
        exhibitionId,
        exhibitionTimeZone,
        target,
        captureGroupId: context.captureGroupId,
      },
      path: path.current,
      typed: latest.current,
      replaces: replaces ?? null,
    });
    // 外壳先接着留住后退，这一屏再放开（`onDone` 以后卸载时）：中间不能断，见 `guardBack`。
    guardBack();
    onDone({ kind: "cancelled" });
    return true;
  }

  function edit(value: string) {
    setText(value);
    latest.current = value;
    if (everFailed.current) held?.keep(value);
  }

  // 打开期间留住后退（EA-DEVICE-06）：字只在这个组件里，页面一走就没了。外壳里的打字屏由 `guardBack` 留住。
  const letGo = useRef<() => void>(() => undefined);
  const ownsBack = !held;
  useEffect(() => {
    if (!ownsBack) return;
    // 晚一步再放那条历史记录：开发模式（StrictMode）会挂载、卸载、再挂载，马上放的话，退掉第一条的那次后退
    // 晚到，会被当成用户按了后退，刚打开就关掉。
    const timer = window.setTimeout(() => {
      letGo.current = stayOnBack({ keepPage: true });
    }, 0);
    return () => {
      window.clearTimeout(timer);
      // 同步放开：外壳去登录页之前靠 `stayLeaving()` 知道还有一次后退没到。
      letGo.current();
    };
  }, [ownsBack]);

  function leave() {
    if (held) {
      held.leave();
      return;
    }
    // 先放开再关：没有字时后退已经退掉了多放的那条，等卸载才放开的话又会前进回去，历史里多出一条。
    letGo.current();
    onDone({ kind: "cancelled" });
  }
  /** 写了字再关会丢掉这段文字，先问一句；没写字直接关（Designer PR #49 复核第 5 处）。 */
  function close() {
    // 文字正在写进手机：等它有结果，不然放弃以后又存下了，或没存成又冒出来。
    if (saving) return;
    if (!text.trim()) {
      leave();
      return;
    }
    // 面板已经开着时又来一次后退：光标位置已经记过，不要用面板开着时的。
    if (!confirmClose && box.current)
      caret.current = [box.current.selectionStart, box.current.selectionEnd];
    setConfirmClose(true);
  }
  // 后退和 ✕ 走同一条路：有字先问，没字直接关（Designer 2026-12-26、2027-01-02）。
  useBackAttempt(() => {
    // 外壳里正盖着没存进手机的内容：后退归它管，下面这一屏不动，不然会被关掉，或叠出两个面板。
    if (!held && getUnsaved().length) return;
    close();
  });

  // “继续写”以后光标回到原来的位置接着打；没存成的那一屏照旧不弹键盘，免得盖住失败那一行。
  const wasAsking = useRef(false);
  useEffect(() => {
    if (wasAsking.current && !confirmClose && !held && box.current) {
      // 先失焦再聚焦：从后退打开的面板关掉时，Chromium 自己把焦点还给输入框，但光标到了开头、按键也打不进去，
      // 这时直接 focus() 什么都不做（已经有焦点了）。
      box.current.blur();
      box.current.focus();
      box.current.setSelectionRange(...caret.current);
    }
    wasAsking.current = confirmClose;
  }, [confirmClose, held]);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="typing-title"
      className="fixed inset-0 z-40 flex flex-col bg-paper px-4 pt-[calc(env(safe-area-inset-top)+0.75rem)] pb-[calc(env(safe-area-inset-bottom)+0.75rem)]"
    >
      <div className="flex items-center gap-2">
        <Button variant="ghost" aria-label="关闭" onClick={close}>
          ✕
        </Button>
        <h1 id="typing-title" className="m-0 flex-1 text-title font-bold">
          打字记录
        </h1>
        {/* 没存成时焦点在这里（和没换界面一样），手机上也不会又弹出键盘盖住失败那一行。 */}
        <Button
          autoFocus={startedFailed}
          loading={saving}
          disabled={!check.ok}
          onClick={() => void save()}
        >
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
        ref={box}
        id="typing-text"
        autoFocus={!startedFailed}
        value={text}
        onChange={(event) => edit(event.target.value)}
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
        description={`写好的内容不会保存。${held?.stillKept ?? ""}`}
      >
        <div className="grid gap-2">
          <Button variant="danger-solid" size="lg" block onClick={leave}>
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
  replaces,
  captureGroupId = null,
}: {
  /** “改为打字”：打的字代替这一条。 */
  replaces?: LocalItem;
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

  // 要不要弹说明只在打开时看一次。回到前台会重新读 /me，`dataFlow` 每次都是新对象：放进依赖里，
  // 录音屏就会卸载再挂上，自己又开始一段新录音，正在写的那段没存成时就丢了（M1 item 197，QA）。
  const latestFlow = useRef(dataFlow);
  useEffect(() => {
    latestFlow.current = dataFlow;
  }, [dataFlow]);

  useEffect(() => {
    if (mode !== "voice") return;
    let active = true;
    void noticeNeeded(userId, latestFlow.current).then((needed) => {
      if (active) setStage(needed ? "notice" : "capturing");
    });
    return () => {
      active = false;
      setStage("checking");
    };
  }, [mode, userId]);

  useKeepPage(mode !== null);

  // 没存进手机的那段后来存成了（`UnsavedCaptureHost`）：和这一页自己存成时一样告诉调用方。
  const leadId = target.kind === "lead" ? target.leadId : null;
  useEffect(() => {
    // 这一页正在录或正在打另一条：不认领，不然 `onDone` 会把这一条关掉；提示由外壳来出。
    if (replaces || mode) return;
    return onUnsavedSaved(({ context }, done) => {
      if (done.item.captureKind === "card") return false; // 名片由 `CardCapture` 认领
      const savedFor = context.target.kind === "lead" ? context.target.leadId : null;
      if (savedFor !== leadId) return false;
      onDone(done);
      return true;
    });
  }, [mode, replaces, leadId, onDone]);

  if (mode === "text")
    return (
      <TypingScreen
        target={target}
        captureGroupId={captureGroupId}
        replaces={replaces}
        onDone={onDone}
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
        onDecline={() => onDone({ kind: "cancelled" })}
      />
      {stage === "capturing" ? (
        <RecordingScreen
          exhibitionName={exhibitionName}
          target={target}
          captureGroupId={captureGroupId}
          onDone={onDone}
        />
      ) : null}
    </>
  );
}

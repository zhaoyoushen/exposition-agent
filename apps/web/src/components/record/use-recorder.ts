"use client";

/**
 * 录音并存进手机（EA-17、EA-08；技术提案 §12.1，架构师 Q3、E1）。
 *
 * - 写入方式由 `recordingWriteMode()` 选：确认是 Chromium 的每秒一块、每块一条记录；其他的停止时一次写入；
 * - 自动停止并存下：页面隐藏（`visibilitychange → hidden`）、关闭（`pagehide`）、麦克风轨道结束
 *   （`ended`，iOS 来电会这样）都**立即**停；轨道 `mute` 持续满 2 秒才停（`MUTE_STOP_MS`），
 *   2 秒内 `unmute` 就继续录；单段满 3 分钟自动停；
 * - “说完了”到写入完成目标 ≤ 3 秒；写入失败（配额、无痕模式）时把录音整段交给
 *   `onWriteFailed`，这里就不再管它：由外壳里的 `UnsavedCaptureHost` 显示 08-05 阻断面板、“再存一次”；
 * - 录音期间请求屏幕常亮（Screen Wake Lock），不支持时不处理；
 * - 页面在后台、这次已经放弃或录音屏已经离开时**不开始录音**（EA-DEVICE-05）：麦克风可能在用户走开以后
 *   才打开，那时立刻关掉它，不然会在用户不知道的情况下一直录；
 * - 录音途中离开录音屏（后退）：**先 `stop()`、等数据交出来并存下，再关麦克风**。顺序不能反：iPhone 的
 *   浏览器（WebKit）在轨道先结束时只给一个空数据，整段录音就没了；Chromium 两种顺序都给，所以电脑上看不出。
 *   停了 3 秒还等不到 stop 事件就只关麦克风（`STOP_WAIT_MS`），数据晚到照样存；
 * - 一个字节都没录到时（不管什么原因）不存，调用 `onNotRecorded("empty")`，绝不能说成“已存到手机”。
 *
 * .NET 类比：MediaRecorder 像一个会按时间片触发 `DataAvailable` 事件的录音器；`stop()` 之后最后一段
 * 数据还会再来一次 `dataavailable`，所以“停止”和“写完”是两件事，要等 `stop` 事件之后才算录完。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHUNK_MS,
  MAX_RECORDING_MS,
  MUTE_STOP_MS,
  recordingMime,
  recordingWriteMode,
} from "@/lib/local-queue/recording-mode";
import {
  appendChunk,
  finishRecording,
  replaceRecording,
  startRecording,
} from "@/lib/local-queue/store";
import type { CaptureContext, LocalItem } from "@/lib/local-queue/types";
import { levelMeter, micError, SILENCE_LEVEL, type MicError } from "./mic";

export type { MicError };

export type RecorderPhase = "idle" | "requesting" | "recording" | "saving";

/** `left`：用户自己离开了录音屏（后退）。不算被打断，再存成功时说“已存到手机”。 */
export type StopReason = "done" | "interrupted" | "limit" | "left";

/** 没有录音：`not_started` 没有开始录；`empty` 录了，但一点声音都没录到。都没有存。 */
export type NotRecorded = "not_started" | "empty";

/** 停了以后最多等这么久：麦克风不能一直开着等一个不来的 stop 事件。 */
export const STOP_WAIT_MS = 3000;

export type RecorderResult = { item: LocalItem; reason: StopReason; durationMs: number };

/** 没存进手机的录音：再存所需要的全部东西。 */
export type FailedRecording = {
  context: CaptureContext;
  audio: Blob;
  durationMs: number;
  firstSavedAt: number;
  draftId: string | null;
  reason: StopReason;
};

type WakeLockLike = { release: () => Promise<void> };

/** 每次都重新读：等麦克风的前后可能不一样（写成函数，TypeScript 也不会以为它没变过）。 */
const pageHidden = () => document.visibilityState === "hidden";

export function useRecorder({
  getContext,
  onSaved,
  onWriteFailed,
  onNotRecorded,
}: {
  /** 存下时的上下文（所属账号、epoch、展会、目标）；没有当前展会时返回 null。 */
  getContext: () => CaptureContext | null;
  onSaved: (result: RecorderResult) => void;
  /** 写入手机失败。页面在保存途中已经离开时也会调用，录音不能因此丢掉。 */
  onWriteFailed: (failed: FailedRecording) => void;
  /**
   * 没有录音，麦克风已关，什么都没存。用户自己放弃时不调用。
   * - `not_started`：要开始时页面在后台，或麦克风已经断了；已经离开录音屏时不调用；
   * - `empty`：录了但一个字节都没有。离开录音屏以后才知道时也调用，那时 `left` 是 true。
   */
  onNotRecorded: (why: NotRecorded, left: boolean) => void;
}) {
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [silentFor, setSilentFor] = useState(0);
  const [error, setError] = useState<MicError | null>(null);
  // 从开始录到 stop 事件为止；事件来了就清空。不是 null 就说明数据还没全交出来，不能关麦克风。
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const meter = useRef<ReturnType<typeof levelMeter>>(null);
  const startedAt = useRef(0);
  const chunks = useRef<Blob[]>([]);
  // 边录边写的草稿：写入一旦失败（配额、无痕模式）就不再往库里写，`failed` 记下；录音照样留在内存里
  // （`chunks`），停止时整段一次写入，再失败就交给 `onWriteFailed`（Designer PR #49 第 1 处）。
  const draft = useRef<{
    item: LocalItem | null;
    seq: number;
    writes: Promise<void>;
    failed: boolean;
  }>({ item: null, seq: 0, writes: Promise.resolve(), failed: false });
  const reason = useRef<StopReason>("done");
  const wake = useRef<WakeLockLike | null>(null);
  const muteTimer = useRef<number | null>(null);
  const stopTimer = useRef<number | null>(null);
  const stoppedAt = useRef<number | null>(null);
  const tick = useRef<number | null>(null);
  // 第几次开始。放弃时加一：等麦克风回来后号码对不上，就知道这一次已经作废。
  const attempt = useRef(0);
  const mounted = useRef(false);
  const onSavedRef = useRef(onSaved);
  const onWriteFailedRef = useRef(onWriteFailed);
  const onNotRecordedRef = useRef(onNotRecorded);
  useEffect(() => {
    onSavedRef.current = onSaved;
    onWriteFailedRef.current = onWriteFailed;
    onNotRecordedRef.current = onNotRecorded;
  }, [onSaved, onWriteFailed, onNotRecorded]);

  const release = useCallback(() => {
    if (tick.current !== null) window.clearInterval(tick.current);
    tick.current = null;
    if (muteTimer.current !== null) window.clearTimeout(muteTimer.current);
    muteTimer.current = null;
    if (stopTimer.current !== null) window.clearTimeout(stopTimer.current);
    stopTimer.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    meter.current?.close();
    meter.current = null;
    void wake.current?.release().catch(() => undefined);
    wake.current = null;
  }, []);

  /** 停止录音（任何原因）。真正的写入在 MediaRecorder 的 stop 事件里。 */
  const stop = useCallback(
    (why: StopReason = "done") => {
      const current = recorder.current;
      if (!current || current.state === "inactive") return;
      reason.current = why;
      stoppedAt.current = Date.now();
      setPhase("saving");
      // stop 事件里会 `release()`，它会清掉这个定时器。
      stopTimer.current = window.setTimeout(release, STOP_WAIT_MS);
      current.stop();
    },
    [release],
  );

  /** 屏幕常亮。批下来时这一段已经停了就马上放掉；不支持或被拒绝时不处理，录音照常。 */
  const keepAwake = useCallback(async (rec: MediaRecorder, media: MediaStream) => {
    try {
      const lock = await (
        navigator as unknown as { wakeLock?: { request: (t: "screen") => Promise<WakeLockLike> } }
      ).wakeLock?.request("screen");
      // 看的是这一段的录音器和麦克风，不是“现在有没有在录”：那可能已经是下一段了。
      if (rec.state !== "inactive" && stream.current === media) wake.current = lock ?? null;
      else await lock?.release();
    } catch {
      // 见上：录音不受影响。
    }
  }, []);

  const start = useCallback(async () => {
    if (phase !== "idle") return;
    const ctx = getContext();
    if (!ctx) return;
    setError(null);
    if (pageHidden()) {
      onNotRecordedRef.current("not_started", false);
      return;
    }
    const id = ++attempt.current;
    const abandoned = () => id !== attempt.current || !mounted.current;
    setPhase("requesting");
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (abandoned()) return;
      setError(micError(err));
      setPhase("idle");
      return;
    }
    // 等权限时用户可能已经走开。从这里到 `rec.start()` 之间不能有 await：中间一停下来，
    // 切到后台的事件就会落在“查过了、还没开始录”的空档里（EA-DEVICE-05 的起因）。
    // 轨道已经结束（切走再回来时会有）也不能开始：`rec.start()` 会抛错，界面停在“请稍候”。
    const ended = media.getTracks().some((track) => track.readyState === "ended");
    if (abandoned() || ended || pageHidden()) {
      media.getTracks().forEach((track) => track.stop());
      if (abandoned()) return;
      setPhase("idle");
      onNotRecordedRef.current("not_started", false);
      return;
    }
    stream.current = media;
    meter.current = levelMeter(media);
    const mode = recordingWriteMode();
    const mime = recordingMime(mode);
    const rec = mime ? new MediaRecorder(media, { mimeType: mime }) : new MediaRecorder(media);
    chunks.current = [];
    draft.current = { item: null, seq: 0, writes: Promise.resolve(), failed: false };
    // `stop()` 会写上真正的原因；没人调用它录音就停了，只能是麦克风被系统关掉（来电）。
    reason.current = "interrupted";
    startedAt.current = Date.now();
    stoppedAt.current = null;
    setElapsed(0);
    setSilentFor(0);

    rec.ondataavailable = (event) => {
      if (!event.data || event.data.size === 0) return;
      // 两种方式都把录音留在内存里：写入手机失败时，页面开着就不会丢（“再存一次”整段写）。
      chunks.current.push(event.data);
      if (mode === "on_stop") return;
      // chunked：每一块一条记录；写入按顺序串起来，第一块建草稿（first_saved_at 就是这一刻）。
      const piece = event.data;
      const state = draft.current;
      state.writes = state.writes.then(async () => {
        if (state.failed) return;
        const duration = Date.now() - startedAt.current;
        try {
          if (!state.item) {
            state.item = await startRecording(ctx, piece, rec.mimeType || mime);
            state.seq = 1;
          } else {
            await appendChunk(state.item.id, state.seq, piece, duration);
            state.seq += 1;
          }
        } catch {
          // QuotaExceededError 等：不再分块写，停止时整段写（不留未处理的异常）。
          state.failed = true;
        }
      });
    };

    rec.onstop = () => {
      recorder.current = null;
      release();
      // 算到停止那一刻：stop 事件可能来得很晚。
      const durationMs = (stoppedAt.current ?? Date.now()) - startedAt.current;
      void (async () => {
        const blob = new Blob(chunks.current, {
          type: rec.mimeType || mime || (mode === "on_stop" ? "audio/mp4" : "audio/webm"),
        });
        await draft.current.writes;
        const partial = draft.current.item;
        const draftId = partial?.id ?? null;
        const firstSavedAt = partial ? Date.parse(partial.firstSavedAt) : startedAt.current;
        // 一个字节都没有：不存空录音，告诉用户这一段没录到。有一点数据就照常存。
        if (blob.size === 0 && !draftId) {
          setPhase("idle");
          onNotRecordedRef.current("empty", !mounted.current);
          return;
        }
        try {
          let item: LocalItem | null = null;
          if (mode === "chunked" && !draft.current.failed && draftId) {
            item = await finishRecording(draftId, durationMs).catch(() => null);
          }
          // 停止时写入的模式；或边录边写中途写入失败：整段一次写入，同一事务去掉半截草稿。
          item ??= await replaceRecording(ctx, draftId, blob, durationMs, firstSavedAt);
          draft.current = { item: null, seq: 0, writes: Promise.resolve(), failed: false };
          setPhase("idle");
          onSavedRef.current({ item, reason: reason.current, durationMs });
        } catch {
          // 时长按停止那一刻算，不按点“再存一次”的时候算。
          onWriteFailedRef.current({
            context: ctx,
            audio: blob,
            durationMs,
            firstSavedAt,
            draftId,
            reason: reason.current,
          });
        }
      })();
    };

    // 麦克风轨道：ended 立即停；mute 满 2 秒才停，2 秒内 unmute 继续（架构师 E1）。
    const track = media.getAudioTracks()[0];
    if (track) {
      track.onended = () => stop("interrupted");
      track.onmute = () => {
        if (muteTimer.current !== null) window.clearTimeout(muteTimer.current);
        muteTimer.current = window.setTimeout(() => stop("interrupted"), MUTE_STOP_MS);
      };
      track.onunmute = () => {
        if (muteTimer.current !== null) window.clearTimeout(muteTimer.current);
        muteTimer.current = null;
      };
    }

    if (mode === "chunked") rec.start(CHUNK_MS);
    else rec.start();
    recorder.current = rec;
    setPhase("recording");
    tick.current = window.setInterval(() => {
      const ms = Date.now() - startedAt.current;
      setElapsed(ms);
      const value = meter.current?.read() ?? 0;
      setLevel(value);
      setSilentFor((old) => (value < SILENCE_LEVEL ? old + 250 : 0));
      if (ms >= MAX_RECORDING_MS) stop("limit");
    }, 250);
    // 开始录音之后才申请，也不等它。
    void keepAwake(rec, media);
  }, [phase, getContext, keepAwake, release, stop]);

  /** 放弃这段录音（二次确认后）：停止，不写入；已经写进去的草稿块删掉。 */
  const discard = useCallback(async () => {
    attempt.current += 1;
    const current = recorder.current;
    if (current && current.state !== "inactive") {
      current.ondataavailable = null;
      current.onstop = null;
      current.stop();
    }
    recorder.current = null;
    release();
    await draft.current.writes.catch(() => undefined);
    const id = draft.current.item?.id;
    draft.current = { item: null, seq: 0, writes: Promise.resolve(), failed: false };
    setPhase("idle");
    return id ?? null;
  }, [release]);

  // 切到后台、页面关闭：立即停止并存下（两种写入方式都一样）。从挂载起就监听，不等 `phase` 变成
  // recording：那要等 React 重画，刚开始录就切走会漏掉。没在录时 `stop` 什么都不做。
  useEffect(() => {
    const onHidden = () => {
      if (pageHidden()) stop("interrupted");
    };
    const onPageHide = () => stop("interrupted");
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [stop]);

  // 离开录音屏：还在录就先停，麦克风由 stop 事件去关；存下的过程不靠这个组件还在不在。
  // 挂载时要重新设成 true：开发模式（StrictMode）会先清理一遍再挂载。
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (recorder.current) stop("left");
      else release();
    };
  }, [release, stop]);

  return {
    phase,
    elapsed,
    level,
    silentFor,
    error,
    start,
    stop,
    discard,
    clearError: () => setError(null),
  };
}

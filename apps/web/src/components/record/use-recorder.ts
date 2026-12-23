"use client";

/**
 * 录音并存进手机（EA-17、EA-08；技术提案 §12.1，架构师 Q3、E1）。
 *
 * - 写入方式由 `recordingWriteMode()` 选：Chromium 每秒一块、每块一条记录；WebKit 停止时一次写入；
 * - 自动停止并存下：页面隐藏（`visibilitychange → hidden`）、关闭（`pagehide`）、麦克风轨道结束
 *   （`ended`，iOS 来电会这样）都**立即**停；轨道 `mute` 持续满 2 秒才停（`MUTE_STOP_MS`），
 *   2 秒内 `unmute` 就继续录；单段满 3 分钟自动停；
 * - “说完了”到写入完成目标 ≤ 3 秒；写入失败（配额、无痕模式）时录音还在内存里，页面显示 08-05 阻断面板，
 *   可以“再存一次”；
 * - 录音期间请求屏幕常亮（Screen Wake Lock），不支持时不处理。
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

export type RecorderPhase = "idle" | "requesting" | "recording" | "saving" | "write_failed";

export type StopReason = "done" | "interrupted" | "limit";

export type RecorderResult = { item: LocalItem; reason: StopReason; durationMs: number };

export type MicError = "denied" | "missing" | "busy" | "other";

function micError(error: unknown): MicError {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError") return "missing";
  if (name === "NotReadableError") return "busy";
  return "other";
}

type WakeLockLike = { release: () => Promise<void> };

/** 电平 0–1（用于电平条和“没听到声音”）。 */
function levelMeter(stream: MediaStream): { read: () => number; close: () => void } | null {
  const Ctx =
    typeof window !== "undefined"
      ? (window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined;
  if (!Ctx) return null;
  try {
    const context = new Ctx();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    return {
      read: () => {
        analyser.getByteTimeDomainData(data);
        let peak = 0;
        for (const value of data) peak = Math.max(peak, Math.abs(value - 128));
        return Math.min(1, peak / 64);
      },
      close: () => void context.close().catch(() => undefined),
    };
  } catch {
    return null;
  }
}

export function useRecorder({
  getContext,
  onSaved,
}: {
  /** 存下时的上下文（所属账号、epoch、展会、目标）；没有当前展会时返回 null。 */
  getContext: () => CaptureContext | null;
  onSaved: (result: RecorderResult) => void;
}) {
  const [phase, setPhase] = useState<RecorderPhase>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [silentFor, setSilentFor] = useState(0);
  const [error, setError] = useState<MicError | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const meter = useRef<ReturnType<typeof levelMeter>>(null);
  const startedAt = useRef(0);
  const chunks = useRef<Blob[]>([]);
  // 边录边写的草稿：写入一旦失败（配额、无痕模式）就不再往库里写，`failed` 记下；录音照样留在内存里
  // （`chunks`），停止时整段一次写入，失败就显示 08-05、“再存一次”再整段写（Designer PR #49 第 1 处）。
  const draft = useRef<{
    item: LocalItem | null;
    seq: number;
    writes: Promise<void>;
    failed: boolean;
  }>({ item: null, seq: 0, writes: Promise.resolve(), failed: false });
  const reason = useRef<StopReason>("done");
  const context = useRef<CaptureContext | null>(null);
  const pending = useRef<{ blob: Blob; durationMs: number } | null>(null);
  const wake = useRef<WakeLockLike | null>(null);
  const muteTimer = useRef<number | null>(null);
  const tick = useRef<number | null>(null);
  const onSavedRef = useRef(onSaved);
  useEffect(() => {
    onSavedRef.current = onSaved;
  }, [onSaved]);

  const release = useCallback(() => {
    if (tick.current !== null) window.clearInterval(tick.current);
    tick.current = null;
    if (muteTimer.current !== null) window.clearTimeout(muteTimer.current);
    muteTimer.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    meter.current?.close();
    meter.current = null;
    void wake.current?.release().catch(() => undefined);
    wake.current = null;
  }, []);

  /** 停止录音（任何原因）。真正的写入在 MediaRecorder 的 stop 事件里。 */
  const stop = useCallback((why: StopReason = "done") => {
    const current = recorder.current;
    if (!current || current.state === "inactive") return;
    reason.current = why;
    setPhase("saving");
    current.stop();
  }, []);

  /** 整段一次写入（停止时写入的模式，或边录边写中途失败后），同一事务去掉半截草稿。 */
  const persistWhole = useCallback(async (blob: Blob, durationMs: number) => {
    const ctx = context.current;
    if (!ctx) throw new Error("no context");
    const partial = draft.current.item;
    const first = partial ? Date.parse(partial.firstSavedAt) : startedAt.current;
    const item = await replaceRecording(ctx, partial?.id ?? null, blob, durationMs, first);
    draft.current = { item: null, seq: 0, writes: Promise.resolve(), failed: false };
    return item;
  }, []);

  /** 写入失败后“再存一次”（08-05）：录音还在内存里。 */
  const retrySave = useCallback(async () => {
    const saved = pending.current;
    if (!saved) return;
    setPhase("saving");
    // 时长按停止那一刻算，不按点“再存一次”的时候算。
    const { blob, durationMs } = saved;
    try {
      const item = await persistWhole(blob, durationMs);
      pending.current = null;
      setPhase("idle");
      onSavedRef.current({ item, reason: reason.current, durationMs });
    } catch {
      setPhase("write_failed");
    }
  }, [persistWhole]);

  const start = useCallback(async () => {
    if (phase !== "idle") return;
    const ctx = getContext();
    if (!ctx) return;
    context.current = ctx;
    setError(null);
    setPhase("requesting");
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      setError(micError(err));
      setPhase("idle");
      return;
    }
    stream.current = media;
    meter.current = levelMeter(media);
    const mode = recordingWriteMode();
    const mime = recordingMime();
    const rec = mime ? new MediaRecorder(media, { mimeType: mime }) : new MediaRecorder(media);
    recorder.current = rec;
    chunks.current = [];
    draft.current = { item: null, seq: 0, writes: Promise.resolve(), failed: false };
    reason.current = "done";
    startedAt.current = Date.now();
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
      release();
      const durationMs = Date.now() - startedAt.current;
      void (async () => {
        const blob = new Blob(chunks.current, {
          type: rec.mimeType || mime || (mode === "on_stop" ? "audio/mp4" : "audio/webm"),
        });
        // 写入失败时“再存一次”用它：录音一直在内存里，直到真正存进手机。
        pending.current = { blob, durationMs };
        try {
          await draft.current.writes;
          let item: LocalItem | null = null;
          if (mode === "chunked" && !draft.current.failed && draft.current.item) {
            item = await finishRecording(draft.current.item.id, durationMs).catch(() => null);
          }
          // 停止时写入的模式；或边录边写中途写入失败：整段一次写入，同一事务去掉半截草稿。
          item ??= await persistWhole(blob, durationMs);
          pending.current = null;
          setPhase("idle");
          onSavedRef.current({ item, reason: reason.current, durationMs });
        } catch {
          setPhase("write_failed");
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

    try {
      const lock = await (
        navigator as unknown as { wakeLock?: { request: (t: "screen") => Promise<WakeLockLike> } }
      ).wakeLock?.request("screen");
      wake.current = lock ?? null;
    } catch {
      wake.current = null;
    }

    if (mode === "chunked") rec.start(CHUNK_MS);
    else rec.start();
    setPhase("recording");
    tick.current = window.setInterval(() => {
      const ms = Date.now() - startedAt.current;
      setElapsed(ms);
      const value = meter.current?.read() ?? 0;
      setLevel(value);
      setSilentFor((old) => (value < 0.02 ? old + 250 : 0));
      if (ms >= MAX_RECORDING_MS) stop("limit");
    }, 250);
  }, [phase, getContext, persistWhole, release, stop]);

  /** 放弃这段录音（二次确认后）：停止，不写入；已经写进去的草稿块删掉。 */
  const discard = useCallback(async () => {
    const current = recorder.current;
    if (current && current.state !== "inactive") {
      current.ondataavailable = null;
      current.onstop = null;
      current.stop();
    }
    release();
    await draft.current.writes.catch(() => undefined);
    const id = draft.current.item?.id;
    draft.current = { item: null, seq: 0, writes: Promise.resolve(), failed: false };
    pending.current = null;
    setPhase("idle");
    return id ?? null;
  }, [release]);

  // 切到后台、页面关闭：立即停止并存下（两种写入方式都一样）。
  useEffect(() => {
    if (phase !== "recording") return;
    const onHidden = () => {
      if (document.visibilityState === "hidden") stop("interrupted");
    };
    const onPageHide = () => stop("interrupted");
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [phase, stop]);

  useEffect(() => release, [release]);

  return {
    phase,
    elapsed,
    level,
    silentFor,
    error,
    start,
    stop,
    discard,
    retrySave,
    clearError: () => setError(null),
  };
}

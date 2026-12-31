"use client";

/**
 * 上手引导的试录（EA-21；states.md §7“试录的规则”）：只检查麦克风能不能用。
 *
 * 和正式录音（`record/use-recorder.ts`）的关系：只共用 `record/mic.ts` 里的两样——打不开时的分类
 * `micError` 和量音量的 `levelMeter`。这里**没有** MediaRecorder，所以根本不产生音频数据：
 * 不写手机（IndexedDB、本地队列、“没存进手机”的持有处都不碰）、不上传、不调用任何模型，
 * 也不检查数据去向说明（`notice_seen` 不读不写）。
 *
 * 一次试录的过程（`start()`，“开始试录”和“再试一次”都调用它）：
 * 1. `getUserMedia({ audio: true })`：打不开 → 结果是拒绝 / 没有麦克风 / 被占着 / 其它，马上知道；
 * 2. 建音量表并确认它真的在跑（`running()`：`resume()` 后 `state === "running"`）。建不起来或没在跑
 *    → 结果“量不了音量”（13-12），马上关掉麦克风。绝不能把它报成“没听到声音”；
 * 3. 听 10 秒，每 250ms 读一次音量；有一次达到门槛（和录音屏判断“没听到声音”的同一个）就算收到了声音；
 * 4. 10 秒到 → “能用”或“没听到声音”。
 *
 * 麦克风什么时候关（停掉所有轨道、关掉 AudioContext）：出结果、再试一次（先关上一次的）、`cancel()`
 * （跳过）、组件卸载、切到后台或页面关闭（这次作废，回到“开始前”）、麦克风轨道自己结束（来电）。
 *
 * 为什么按次数数 10 秒而不看时钟：页面在后台时定时器会变慢，但那时试录已经作废；在前台时 40 次 × 250ms
 * 就是 10 秒。这样也不依赖系统时间（浏览器测试里时间是固定的）。
 *
 * .NET 类比：`run` 这个递增的编号相当于每次操作一个新的 `CancellationTokenSource`——异步步骤回来后先看
 * 编号还是不是自己的，不是就说明这次已被取消，把刚拿到的麦克风关掉、什么都不改。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { levelMeter, micError, SILENCE_LEVEL, type LevelMeter, type MicError } from "../record/mic";

export const TRIAL_MS = 10_000;
const TICK_MS = 250;
const TOTAL_TICKS = TRIAL_MS / TICK_MS;

/** ok：收到过声音；silent：一直没声音；unmeasurable：麦克风开了但量不了音量；其余是打不开的原因。 */
export type TrialResult = "ok" | "silent" | "unmeasurable" | MicError;

export type TrialState =
  | { phase: "idle" }
  /** 正在打开麦克风（浏览器可能正在问权限）。 */
  | { phase: "opening" }
  | { phase: "listening"; secondsLeft: number; level: number }
  | { phase: "result"; result: TrialResult };

const IDLE: TrialState = { phase: "idle" };

export function useMicTrial() {
  const [state, setState] = useState<TrialState>(IDLE);
  const run = useRef(0);
  const stream = useRef<MediaStream | null>(null);
  const meter = useRef<LevelMeter | null>(null);
  const timer = useRef<number | null>(null);
  const active = useRef(false);

  /** 关掉麦克风和音量表，停掉计时。可以重复调用。 */
  const release = useCallback(() => {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
    meter.current?.close();
    meter.current = null;
    active.current = false;
  }, []);

  /** 放弃这一次（跳过、切到后台）：关麦克风，回到“开始前”。 */
  const cancel = useCallback(() => {
    run.current += 1;
    release();
    setState(IDLE);
  }, [release]);

  const start = useCallback(async () => {
    const id = ++run.current;
    release();
    active.current = true;
    setState({ phase: "opening" });
    const finish = (result: TrialResult) => {
      release();
      setState({ phase: "result", result });
    };

    let media: MediaStream;
    try {
      // 不支持录音的浏览器没有 mediaDevices：归到“其它原因打不开”（13-11）。
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      if (id === run.current) finish(micError(error));
      return;
    }
    if (id !== run.current) {
      // 等权限的时候已经跳过或切到后台了：这次拿到的麦克风直接关掉。
      media.getTracks().forEach((track) => track.stop());
      return;
    }
    stream.current = media;
    const levels = levelMeter(media);
    meter.current = levels;
    const measurable = levels ? await levels.running() : false;
    // 这期间被取消的话，`cancel()` 已经把上面记下的麦克风和音量表关掉了。
    if (id !== run.current) return;
    if (!levels || !measurable) {
      finish("unmeasurable");
      return;
    }

    const track = media.getAudioTracks()[0];
    if (track)
      track.onended = () => {
        if (id === run.current) cancel();
      };
    let ticks = 0;
    let heard = false;
    setState({ phase: "listening", secondsLeft: TRIAL_MS / 1000, level: 0 });
    timer.current = window.setInterval(() => {
      ticks += 1;
      const level = levels.read();
      if (level >= SILENCE_LEVEL) heard = true;
      if (ticks >= TOTAL_TICKS) {
        finish(heard ? "ok" : "silent");
        return;
      }
      setState({
        phase: "listening",
        secondsLeft: Math.ceil((TRIAL_MS - ticks * TICK_MS) / 1000),
        level,
      });
    }, TICK_MS);
  }, [cancel, release]);

  // 切到后台、页面关闭：正在进行的这次作废，麦克风关掉，回来是“开始前”。已经出来的结果留着。
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden" && active.current) cancel();
    };
    const onPageHide = () => {
      if (active.current) cancel();
    };
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [cancel]);

  // 离开这一步（卸载）：作废并关麦克风。
  useEffect(
    () => () => {
      run.current += 1;
      release();
    },
    [release],
  );

  return { state, start, cancel };
}

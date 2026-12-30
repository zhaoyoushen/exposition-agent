/**
 * 麦克风的两样小工具，正式录音（`use-recorder.ts`）和上手引导的试录（`onboarding/use-mic-trial.ts`，EA-21）共用：
 *
 * - `micError`：`getUserMedia` 打不开时的分类（拒绝、没有麦克风、被占着、其它）；
 * - `levelMeter`：量音量（0–1），用于电平条和“没听到声音”。
 *
 * 两个函数是从 `use-recorder.ts` 原样搬来的（EA-21，架构师要求）。`levelMeter` 只多了一个 `running()`：
 * 试录要知道“这个浏览器现在量不量得了音量”，正式录音不调用它，行为不变。
 *
 * .NET 类比：`AudioContext` 像一条音频处理管线，`AnalyserNode` 是接在上面的一个只读探头；
 * 浏览器可能让管线一直停在 `suspended`（iOS Safari 没有用户点按时），这时探头读到的全是静音。
 */

export type MicError = "denied" | "missing" | "busy" | "other";

export function micError(error: unknown): MicError {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError") return "missing";
  if (name === "NotReadableError") return "busy";
  return "other";
}

/** `running()` 最多等多久：`resume()` 在个别浏览器上可能一直不返回。 */
const RESUME_WAIT_MS = 1000;

export type LevelMeter = {
  read: () => number;
  close: () => void;
  /**
   * 音频管线是不是真的在跑：先 `resume()`，再看 `state`。不是 `running` 时 `read()` 只会读到静音，
   * 不能据此说“没听到声音”（试录显示“量不了音量”，样稿 13-12）。
   */
  running: () => Promise<boolean>;
};

/** 电平 0–1（用于电平条和“没听到声音”）。返回 null：这个浏览器没有 AudioContext，或建不起来。 */
export function levelMeter(stream: MediaStream): LevelMeter | null {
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
      running: async () => {
        await Promise.race([
          context.resume().catch(() => undefined),
          new Promise((resolve) => setTimeout(resolve, RESUME_WAIT_MS)),
        ]);
        return context.state === "running";
      },
    };
  } catch {
    return null;
  }
}

/** 音量低于它算“没声音”：正式录音屏的“没听到声音”和试录用同一个门槛。 */
export const SILENCE_LEVEL = 0.02;

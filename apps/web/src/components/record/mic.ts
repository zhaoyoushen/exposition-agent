/**
 * 麦克风的两样小工具，正式录音（`use-recorder.ts`）和上手引导的试录（`onboarding/use-mic-trial.ts`，EA-21）共用：
 *
 * - `micError`：`getUserMedia` 打不开时的分类（拒绝、没有麦克风、被占着、其它）；
 * - `levelMeter`：量音量（0–1），用于电平条和“没听到声音”。
 *
 * 两个函数是从 `use-recorder.ts` 搬来的（EA-21，架构师要求）。和原来不同的两处：
 * - `levelMeter` 多了一个 `running()`：试录要知道“这个浏览器现在量不量得了音量”，正式录音不调用它；
 * - `read()` 看的是上次读数以来的整段声音，不再只看最后约 11 毫秒（QA EA-QA-41 第 5 条，见 `levelMeter`）。
 *   试录和正式录音屏的“没听到声音”一起受益；门槛、读数间隔、5 秒提示的规则都没变。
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

/**
 * 音量表一次最多能回看多少个采样点（AnalyserNode 的上限）：48 kHz 下约 0.68 秒，96 kHz 下约 0.34 秒，
 * 都长于调用方两次读数的间隔（250 毫秒）。
 */
export const WINDOW_SAMPLES = 32768;
/** 至少看这么多个采样点（音频时钟没走时）：和原来一样，48 kHz 下约 11 毫秒。 */
const MIN_SAMPLES = 512;
/** 多看一点，盖住定时器和音频时钟之间的出入（一个渲染块是 128 个采样点）。 */
const MARGIN_SAMPLES = 256;

/** 离上次读数过了 `elapsed` 秒，这次要回看多少个采样点。 */
export function samplesSince(elapsed: number, sampleRate: number): number {
  const wanted = Math.ceil(Math.max(0, elapsed) * sampleRate) + MARGIN_SAMPLES;
  return Math.min(WINDOW_SAMPLES, Math.max(MIN_SAMPLES, wanted));
}

/** `data`（8 位波形，128 是零）最后 `count` 个采样点里的峰值，换算成 0–1。 */
export function peakLevel(data: Uint8Array, count: number): number {
  let peak = 0;
  for (let index = Math.max(0, data.length - count); index < data.length; index += 1)
    peak = Math.max(peak, Math.abs(data[index] - 128));
  return Math.min(1, peak / 64);
}

/**
 * 电平 0–1（用于电平条和“没听到声音”）。返回 null：这个浏览器没有 AudioContext，或建不起来。
 *
 * `read()` 给出的是**从上一次读数到现在**这段时间里的峰值，不是读数那一刻的音量（QA EA-QA-41 第 5 条）。
 * 原来每次只看最近 512 个采样点（约 11 毫秒），调用方每 250 毫秒读一次，中间约 239 毫秒没有人看：
 * 一声 0.1 秒的短音落在两次读数之间就完全漏掉，试录会判成“没听到声音”。现在音量表留着最近
 * `WINDOW_SAMPLES` 个采样点，每次按音频时钟算出离上次读数过了多久，就回看多长，两次读数之间不留空档。
 * 两次读数隔得比窗口还长（页面在后台、定时器被拖慢）时只能看到窗口那么长，更早的看不到。
 *
 * 为什么不自己另开一个更密的定时器：页面在后台时定时器会被浏览器拖慢，照样有空档；按音频时钟回看
 * 不依赖定时器准不准。.NET 类比：像一个环形缓冲区，读的人每次取“上次读到的位置之后”的全部数据，
 * 而不是只看缓冲区的最后一小段。
 *
 * 返回 null：这个浏览器没有 AudioContext，或建不起来。 */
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
    analyser.fftSize = WINDOW_SAMPLES;
    source.connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    // 上一次读数时音频时钟走到哪了。从建好音量表这一刻算起：第一次读数也要看到这之前的全部声音。
    let lastRead = context.currentTime;
    return {
      read: () => {
        analyser.getByteTimeDomainData(data);
        const now = context.currentTime;
        const elapsed = now - lastRead;
        lastRead = now;
        return peakLevel(data, samplesSince(elapsed, context.sampleRate));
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

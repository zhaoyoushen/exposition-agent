/**
 * 录音写进手机的方式，由一个函数选（架构师 Q3、EA-DEVICE-04）：
 *
 * - `chunked`：只给确认是 Chromium 的浏览器。`MediaRecorder` 每秒产出一块，每块一条记录写进 IndexedDB。
 *   浏览器在录音途中被系统杀掉时最多丢最后一秒。Chromium 的 WebM 块直接拼接可以解码。
 * - `on_stop`：其他所有浏览器，包括 iPhone 上的每一种和认不出的。停止时一次写入。分块模式下每段录音
 *   （包括正常录完的）都是拼起来的，拼接结果不能解码的话录音就全废了；没在真机上验证过（真机假设 A5）
 *   的不分块。代价：录音途中浏览器被杀掉，这段录音会丢。
 *
 * 两种方式在页面隐藏、关闭、麦克风轨道结束时都立即停止并存下（`recording-screen.tsx`）。
 */
export type RecordingWriteMode = "chunked" | "on_stop";

/** 每块的时长（毫秒），只对 chunked 有效。 */
export const CHUNK_MS = 1000;

/** 麦克风轨道 `mute` 持续这么久才停止并存下；在此之前 `unmute` 就继续录（架构师 E1）。 */
export const MUTE_STOP_MS = 2000;

/** 单段录音最长 3 分钟（PO 2026-12-22），到时自动停止并保存。 */
export const MAX_RECORDING_MS = 180_000;

type IsTypeSupported = (mime: string) => boolean;

const browserSupports: IsTypeSupported = (mime) =>
  typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mime);

/**
 * 判断依据：有 `navigator.userAgentData`（只有 Chromium 提供），并且支持 webm。只看 webm 不够：iOS 18.4 起的
 * Safari 也支持 webm。不看 userAgent 字符串（容易被改，也分不清 iOS 上的 Chrome——它的内核同样是 WebKit）。
 */
export function recordingWriteMode(
  isTypeSupported: IsTypeSupported = browserSupports,
): RecordingWriteMode {
  const chromium = Boolean((navigator as { userAgentData?: unknown }).userAgentData);
  const webm = isTypeSupported("audio/webm;codecs=opus") || isTypeSupported("audio/webm");
  return chromium && webm ? "chunked" : "on_stop";
}

const MIMES: Record<RecordingWriteMode, string[]> = {
  chunked: ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"],
  on_stop: ["audio/mp4", "audio/webm;codecs=opus", "audio/ogg;codecs=opus"],
};

/** 选录音格式：分块时优先 webm，整段写时优先 mp4。都不支持时返回空字符串，由浏览器自己定。 */
export function recordingMime(
  mode: RecordingWriteMode,
  isTypeSupported: IsTypeSupported = browserSupports,
): string {
  return MIMES[mode].find(isTypeSupported) ?? "";
}

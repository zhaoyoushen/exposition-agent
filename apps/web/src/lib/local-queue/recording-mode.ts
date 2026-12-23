/**
 * 录音写进手机的方式，由一个函数按浏览器引擎选（架构师 Q3）：
 *
 * - `chunked`（Chromium）：`MediaRecorder` 每秒产出一块，每块一条记录写进 IndexedDB。浏览器在录音
 *   途中被系统杀掉时最多丢最后一秒。Chromium 的 WebM 块直接拼接可以解码。
 * - `on_stop`（WebKit / iPhone）：停止时一次写入。在真 iPhone 上验证拼接后的 MP4 能解码（真机假设 A5）
 *   之前不分块：分块模式下每段录音（包括正常录完的）都是拼起来的，拼接结果不能解码的话所有 iPhone
 *   录音都会废掉。代价：录音途中浏览器被杀掉，这段录音会丢。A5 通过后只改这个函数。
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

/**
 * 判断依据：WebKit 的 MediaRecorder 不支持 `audio/webm`，只给 `audio/mp4`；Chromium 支持 webm。
 * 不看 userAgent 字符串（容易被改，也分不清 iOS 上的 Chrome——它的内核同样是 WebKit）。
 */
export function recordingWriteMode(
  isTypeSupported: (mime: string) => boolean = (mime) =>
    typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mime),
): RecordingWriteMode {
  return isTypeSupported("audio/webm;codecs=opus") || isTypeSupported("audio/webm")
    ? "chunked"
    : "on_stop";
}

/** 选录音格式：优先 webm/opus（Chromium），其次 mp4（WebKit），再次 ogg。 */
export function recordingMime(
  isTypeSupported: (mime: string) => boolean = (mime) =>
    typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mime),
): string {
  for (const mime of ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (isTypeSupported(mime)) return mime;
  }
  return "";
}

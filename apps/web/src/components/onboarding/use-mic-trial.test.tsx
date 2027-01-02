import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMicTrial } from "./use-mic-trial";

/*
 * EA-21 试录：只用 getUserMedia 和音量表。架构师要求的几条都在这里：
 * - 不构造 MediaRecorder，不碰 IndexedDB，不发请求；
 * - 音频管线没在跑（suspended）或没有 AudioContext → “量不了音量”，不是“没听到声音”；
 * - 出结果、再试一次、跳过、切到后台、卸载，麦克风轨道都停掉、AudioContext 关掉。
 */

type Track = { stop: ReturnType<typeof vi.fn>; onended: (() => void) | null };
const tracks: Track[] = [];
function fakeStream(): MediaStream {
  const track: Track = { stop: vi.fn(), onended: null };
  tracks.push(track);
  return { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
}

/** 音量表读到的峰值（0–128 之上的偏移）：0 是静音，64 以上是满格。 */
let peak = 0;
let contextState: AudioContextState = "running";
/** resume() 之后变成什么状态（iOS 上没有用户点按时会一直是 suspended）。 */
let stateAfterResume: AudioContextState = "running";
let resumeHangs = false;
const contexts: FakeContext[] = [];
class FakeContext {
  state = contextState;
  // 音量表按音频时钟算“离上次读数过了多久”（record/mic.test.ts 测这一段）；这里时钟不走，每次看整段替身波形。
  sampleRate = 48_000;
  currentTime = 0;
  close = vi.fn(async () => undefined);
  resume = vi.fn(async () => {
    if (resumeHangs) await new Promise(() => undefined);
    this.state = stateAfterResume;
  });
  constructor() {
    contexts.push(this);
  }
  createMediaStreamSource() {
    return { connect: () => undefined };
  }
  createAnalyser() {
    return {
      fftSize: 0,
      getByteTimeDomainData: (data: Uint8Array) => data.fill(128 + peak),
    };
  }
}

const getUserMedia = vi.fn();
const MediaRecorderSpy = vi.fn();
const openDatabase = vi.fn();
const fetchSpy = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  tracks.length = 0;
  contexts.length = 0;
  peak = 0;
  contextState = "running";
  stateAfterResume = "running";
  resumeHangs = false;
  getUserMedia.mockReset().mockImplementation(async () => fakeStream());
  MediaRecorderSpy.mockClear();
  openDatabase.mockClear();
  fetchSpy.mockClear();
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("MediaRecorder", MediaRecorderSpy);
  vi.stubGlobal("indexedDB", { open: openDatabase });
  vi.stubGlobal("fetch", fetchSpy);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
});

afterEach(() => {
  cleanup();
  // 不管哪一种结局，都没有录音器、没有写手机、没有请求。
  expect(MediaRecorderSpy).not.toHaveBeenCalled();
  expect(openDatabase).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const allStopped = () => tracks.length > 0 && tracks.every((track) => track.stop.mock.calls.length);
const allClosed = () => contexts.every((context) => context.close.mock.calls.length > 0);

async function begin() {
  const hook = renderHook(() => useMicTrial());
  await act(async () => {
    await hook.result.current.start();
  });
  return hook;
}
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

describe("试录", () => {
  it("一开始是“开始前”，不自己打开麦克风", () => {
    const { result } = renderHook(() => useMicTrial());
    expect(result.current.state).toEqual({ phase: "idle" });
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("10 秒里有过声音：能用；结束时麦克风关掉", async () => {
    const { result } = await begin();
    expect(result.current.state).toEqual({ phase: "listening", secondsLeft: 10, level: 0 });
    await wait(3000);
    expect(result.current.state).toMatchObject({ phase: "listening", secondsLeft: 7 });
    peak = 32;
    await wait(250);
    expect(result.current.state).toMatchObject({ level: 0.5 });
    peak = 0;
    await wait(6500);
    expect(result.current.state).toMatchObject({ phase: "listening", secondsLeft: 1 });
    expect(allStopped()).toBe(false);
    await wait(250);
    expect(result.current.state).toEqual({ phase: "result", result: "ok" });
    expect(allStopped()).toBe(true);
    expect(allClosed()).toBe(true);
  });

  it("10 秒里音量一直是零：没听到声音，10 秒结束才知道", async () => {
    const { result } = await begin();
    await wait(9750);
    expect(result.current.state.phase).toBe("listening");
    await wait(250);
    expect(result.current.state).toEqual({ phase: "result", result: "silent" });
    expect(allStopped()).toBe(true);
  });

  it("门槛和录音屏相同：低于 0.02 不算声音", async () => {
    peak = 1; // 1 / 64 ≈ 0.016
    const { result } = await begin();
    await wait(10_000);
    expect(result.current.state).toEqual({ phase: "result", result: "silent" });
  });

  it.each([
    ["NotAllowedError", "denied"],
    ["SecurityError", "denied"],
    ["NotFoundError", "missing"],
    ["NotReadableError", "busy"],
    ["AbortError", "other"],
  ])("打不开（%s）：马上知道是 %s，不等 10 秒", async (name, expected) => {
    getUserMedia.mockRejectedValueOnce(new DOMException("", name));
    const { result } = await begin();
    expect(result.current.state).toEqual({ phase: "result", result: expected });
  });

  it("浏览器不支持录音（没有 mediaDevices）：其它原因打不开", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    const { result } = await begin();
    expect(result.current.state).toEqual({ phase: "result", result: "other" });
  });

  it("音频管线停在 suspended：量不了音量，不是没听到声音；麦克风马上关掉", async () => {
    contextState = "suspended";
    stateAfterResume = "suspended";
    const { result } = await begin();
    expect(contexts[0].resume).toHaveBeenCalled();
    expect(result.current.state).toEqual({ phase: "result", result: "unmeasurable" });
    expect(allStopped()).toBe(true);
    expect(allClosed()).toBe(true);
    await wait(10_000);
    expect(result.current.state).toEqual({ phase: "result", result: "unmeasurable" });
  });

  it("suspended 但 resume() 之后在跑：照常试录", async () => {
    contextState = "suspended";
    const { result } = await begin();
    expect(result.current.state.phase).toBe("listening");
  });

  it("resume() 一直不返回：等 1 秒后按量不了音量", async () => {
    contextState = "suspended";
    resumeHangs = true;
    const { result } = renderHook(() => useMicTrial());
    act(() => void result.current.start());
    await wait(900);
    expect(result.current.state).toEqual({ phase: "opening" });
    await wait(100);
    expect(result.current.state).toEqual({ phase: "result", result: "unmeasurable" });
    expect(allStopped()).toBe(true);
  });

  it("没有 AudioContext：量不了音量", async () => {
    vi.stubGlobal("AudioContext", undefined);
    const { result } = await begin();
    expect(result.current.state).toEqual({ phase: "result", result: "unmeasurable" });
    expect(allStopped()).toBe(true);
  });

  it("试录中跳过：马上停，麦克风关掉，回到开始前", async () => {
    const { result } = await begin();
    await wait(2000);
    act(() => result.current.cancel());
    expect(result.current.state).toEqual({ phase: "idle" });
    expect(allStopped()).toBe(true);
    expect(allClosed()).toBe(true);
    await wait(10_000);
    expect(result.current.state).toEqual({ phase: "idle" });
  });

  it("等权限的时候跳过：之后才拿到的麦克风直接关掉", async () => {
    let allow: (stream: MediaStream) => void = () => undefined;
    getUserMedia.mockImplementationOnce(() => new Promise((resolve) => (allow = resolve)));
    const { result } = renderHook(() => useMicTrial());
    act(() => void result.current.start());
    expect(result.current.state).toEqual({ phase: "opening" });
    act(() => result.current.cancel());
    await act(async () => allow(fakeStream()));
    expect(result.current.state).toEqual({ phase: "idle" });
    expect(allStopped()).toBe(true);
    expect(contexts).toHaveLength(0);
  });

  it.each(["切到后台", "离开这一步"])(
    "等权限的时候%s：之后才拿到的麦克风直接关掉（EA-DEVICE-05）",
    async (how) => {
      let allow: (stream: MediaStream) => void = () => undefined;
      getUserMedia.mockImplementationOnce(() => new Promise((resolve) => (allow = resolve)));
      const { result, unmount } = renderHook(() => useMicTrial());
      act(() => void result.current.start());
      const visibility = vi.spyOn(document, "visibilityState", "get");
      if (how === "切到后台") {
        visibility.mockReturnValue("hidden");
        act(() => void document.dispatchEvent(new Event("visibilitychange")));
      } else unmount();
      await act(async () => allow(fakeStream()));
      expect(allStopped()).toBe(true);
      expect(contexts).toHaveLength(0);
      visibility.mockRestore();
    },
  );

  it("再试一次：直接开始新的一次，上一次的麦克风先关掉", async () => {
    const { result } = await begin();
    await wait(10_000);
    expect(result.current.state).toEqual({ phase: "result", result: "silent" });
    peak = 40;
    await act(async () => {
      await result.current.start();
    });
    expect(result.current.state.phase).toBe("listening");
    expect(tracks[0].stop).toHaveBeenCalled();
    expect(tracks[1].stop).not.toHaveBeenCalled();
    await wait(10_000);
    expect(result.current.state).toEqual({ phase: "result", result: "ok" });
    expect(allStopped()).toBe(true);
  });

  it("切到后台：这次作废，回到开始前；已经出来的结果留着", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const { result } = await begin();
    visibility.mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(result.current.state).toEqual({ phase: "idle" });
    expect(allStopped()).toBe(true);

    visibility.mockReturnValue("visible");
    await act(async () => {
      await result.current.start();
    });
    await wait(10_000);
    visibility.mockReturnValue("hidden");
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    expect(result.current.state).toEqual({ phase: "result", result: "silent" });
    visibility.mockRestore();
  });

  it("麦克风轨道自己结束（来电）：这次作废", async () => {
    const { result } = await begin();
    act(() => tracks[0].onended?.());
    expect(result.current.state).toEqual({ phase: "idle" });
    expect(allStopped()).toBe(true);
  });

  it("离开这一步（卸载）：麦克风关掉", async () => {
    const hook = await begin();
    hook.unmount();
    expect(allStopped()).toBe(true);
    expect(allClosed()).toBe(true);
  });
});

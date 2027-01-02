/**
 * 录音 hook：按浏览器选写入方式（EA-DEVICE-04）；页面在后台时不开始录音、麦克风一定关掉（EA-DEVICE-05）。
 * 麦克风和 MediaRecorder 是替身，IndexedDB 用 fake-indexeddb。
 */
import "fake-indexeddb/auto";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetDatabaseForTests } from "@/lib/local-queue/db";
import { listItems, readAudio } from "@/lib/local-queue/store";
import type { CaptureContext } from "@/lib/local-queue/types";
import { AUDIO, WebkitRecorder, WebkitStream } from "./fake-webkit-recorder";
import { STOP_WAIT_MS, useRecorder } from "./use-recorder";

const CONTEXT: CaptureContext = {
  ownerUserId: "alice",
  teamId: "team-a",
  teamName: "Nordwind 外贸",
  membershipEpoch: "e1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
};

/** 三种格式都支持的录音器。停止时先给最后一段数据，再触发 stop，和浏览器的顺序一样。 */
class FakeRecorder {
  static last: FakeRecorder;
  static made = 0;
  /** 停止时给的最后一段；空串是一个字节都没录到。 */
  static tail = "tail";
  static isTypeSupported = () => true;
  state = "inactive";
  mimeType: string;
  timeslice: number | undefined;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(_: unknown, options: { mimeType: string }) {
    this.mimeType = options.mimeType;
    FakeRecorder.last = this;
    FakeRecorder.made += 1;
  }
  start(timeslice?: number) {
    this.timeslice = timeslice;
    this.state = "recording";
  }
  give(text: string) {
    this.ondataavailable?.({ data: new Blob([text]) });
  }
  stop() {
    this.state = "inactive";
    this.give(FakeRecorder.tail);
    this.onstop?.();
  }
}

/** 麦克风轨道：只关心它有没有被关掉。 */
const track = { stop: vi.fn(), readyState: "live" };
const microphone = { getTracks: () => [track], getAudioTracks: () => [track] };
const getUserMedia = vi.fn();

let visibility: DocumentVisibilityState;
/** 切到后台 / 回到前台：先改状态再发事件，和浏览器的顺序一样。 */
function turn(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(async () => {
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  WebkitRecorder.silent = false;
  FakeRecorder.made = 0;
  FakeRecorder.tail = "tail";
  track.readyState = "live";
  track.stop.mockReset();
  getUserMedia.mockReset().mockResolvedValue(microphone);
  await resetDatabaseForTests();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const key of ["userAgentData", "mediaDevices", "wakeLock"])
    Reflect.deleteProperty(navigator, key);
  Reflect.deleteProperty(document, "visibilityState");
});

function open(options?: { wrapper: typeof StrictMode }) {
  const onSaved = vi.fn();
  const onWriteFailed = vi.fn();
  const onNotRecorded = vi.fn();
  const callbacks = { onSaved, onWriteFailed, onNotRecorded };
  const { result, unmount } = renderHook(
    () => useRecorder({ getContext: () => CONTEXT, ...callbacks }),
    options,
  );
  return { result, unmount, ...callbacks };
}

async function record() {
  const opened = open();
  await act(() => opened.result.current.start());
  return { ...opened, recorder: FakeRecorder.last };
}

/** 点了录音，麦克风还没打开（权限问句开着）。`answer` 让 `getUserMedia` 返回，`refuse` 让它失败。 */
async function waitingForMicrophone() {
  let resolve!: (media: unknown) => void;
  let reject!: (error: unknown) => void;
  getUserMedia.mockReturnValue(
    new Promise((ok, no) => {
      resolve = ok;
      reject = no;
    }),
  );
  const opened = open();
  let starting!: Promise<void>;
  act(() => void (starting = opened.result.current.start()));
  expect(opened.result.current.phase).toBe("requesting");
  const settle = (how: () => void) =>
    act(async () => {
      how();
      await starting;
    });
  return {
    ...opened,
    answer: () => settle(() => resolve(microphone)),
    refuse: () => settle(() => reject(new DOMException("", "NotAllowedError"))),
  };
}

it("支持 webm 的 iPhone：不分块，停止时存下一整段 mp4，结尾没有丢", async () => {
  const { result, onSaved, recorder } = await record();
  expect(recorder.timeslice).toBeUndefined();
  act(() => result.current.stop());
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  const [item] = await listItems("alice");
  expect(item).toMatchObject({ mime: "audio/mp4", chunkCount: 1, state: "saved" });
  expect((await readAudio(item))!.size).toBe("tail".length);
});

it("支持 webm 的 iPhone：写不进手机时，整段录音交给“没存进手机”", async () => {
  const { result, onSaved, onWriteFailed } = await record();
  await resetDatabaseForTests();
  vi.stubGlobal("indexedDB", undefined);
  act(() => result.current.stop("interrupted"));
  await waitFor(() => expect(onWriteFailed).toHaveBeenCalledTimes(1));
  const failed = onWriteFailed.mock.calls[0][0];
  expect(failed).toMatchObject({ reason: "interrupted", draftId: null });
  expect(failed.audio).toMatchObject({ type: "audio/mp4", size: "tail".length });
  expect(onSaved).not.toHaveBeenCalled();
});

it("Chromium：照旧每秒一块，格式是 webm", async () => {
  Object.defineProperty(navigator, "userAgentData", { configurable: true, value: {} });
  const { result, onSaved, recorder } = await record();
  expect(recorder.timeslice).toBe(1000);
  act(() => recorder.give("first"));
  act(() => result.current.stop());
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  const [item] = await listItems("alice");
  expect(item).toMatchObject({ mime: "audio/webm;codecs=opus", chunkCount: 2, state: "saved" });
  expect((await readAudio(item))!.size).toBe("firsttail".length);
});

it("开始前页面已经在后台：不打开麦克风，这次作废", async () => {
  visibility = "hidden";
  const { result, onNotRecorded } = await record();
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(FakeRecorder.made).toBe(0);
  expect(onNotRecorded.mock.calls).toEqual([["not_started", false]]);
  expect(result.current.phase).toBe("idle");
});

it("等麦克风时切到后台：麦克风一打开就关掉，不录音，也不存", async () => {
  const { result, answer, onNotRecorded, onSaved } = await waitingForMicrophone();
  act(() => turn("hidden"));
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(FakeRecorder.made).toBe(0);
  expect(onNotRecorded.mock.calls).toEqual([["not_started", false]]);
  expect(result.current.phase).toBe("idle");
  expect(onSaved).not.toHaveBeenCalled();
  expect(await listItems("alice")).toEqual([]);
});

it("等麦克风时切到后台又回来：照常录音", async () => {
  const { result, answer, onNotRecorded } = await waitingForMicrophone();
  act(() => turn("hidden"));
  act(() => turn("visible"));
  await answer();
  expect(result.current.phase).toBe("recording");
  expect(FakeRecorder.last.state).toBe("recording");
  expect(track.stop).not.toHaveBeenCalled();
  expect(onNotRecorded).not.toHaveBeenCalled();
});

it("等麦克风时点“放弃这段录音”：麦克风一打开就关掉，不录音", async () => {
  const { result, answer, onNotRecorded } = await waitingForMicrophone();
  await act(async () => void (await result.current.discard()));
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(FakeRecorder.made).toBe(0);
  expect(result.current.phase).toBe("idle");
  // 界面已经由“放弃”那一下关掉了，不再通知第二次。
  expect(onNotRecorded).not.toHaveBeenCalled();
});

it("放弃以后麦克风才被拒绝：不再报错", async () => {
  const { result, refuse } = await waitingForMicrophone();
  await act(async () => void (await result.current.discard()));
  await refuse();
  expect(result.current.error).toBeNull();
});

it("等麦克风时离开录音屏（按后退也是这样）：麦克风一打开就关掉，不录音", async () => {
  const { unmount, answer, onNotRecorded } = await waitingForMicrophone();
  unmount();
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(FakeRecorder.made).toBe(0);
  expect(onNotRecorded).not.toHaveBeenCalled();
});

it("刚开始录、屏幕常亮还没批下来就切到后台：立即停并存下，迟到的常亮放掉", async () => {
  let grant!: (lock: unknown) => void;
  const lock = { release: vi.fn(async () => undefined) };
  const request = vi.fn(() => new Promise((ok) => (grant = ok)));
  Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
  const { result, answer, onSaved } = await waitingForMicrophone();
  // 在 `start()` 刚返回、React 还没重画的那一刻切走：监听必须早就挂好了。
  await act(async () => {
    await answer();
    turn("hidden");
  });
  expect(FakeRecorder.last.state).toBe("inactive");
  expect(track.stop).toHaveBeenCalled();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({ reason: "interrupted" });
  expect(result.current.phase).toBe("idle");
  expect(request).toHaveBeenCalledTimes(1);
  await act(async () => grant(lock));
  expect(lock.release).toHaveBeenCalledTimes(1);
});

it.each([
  ["切到后台", () => turn("hidden")],
  ["页面关闭", () => window.dispatchEvent(new Event("pagehide"))],
])("录音中%s：立即停并存下，麦克风关掉", async (_, leave) => {
  const { onSaved } = await record();
  act(() => void leave());
  expect(FakeRecorder.last.state).toBe("inactive");
  expect(track.stop).toHaveBeenCalled();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({ reason: "interrupted" });
  expect(await listItems("alice")).toHaveLength(1);
});

it("麦克风打开时轨道已经断了：不录音，这次作废，不停在“请稍候”", async () => {
  track.readyState = "ended";
  const { result, onNotRecorded } = await record();
  expect(FakeRecorder.made).toBe(0);
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(onNotRecorded.mock.calls).toEqual([["not_started", false]]);
  expect(result.current.phase).toBe("idle");
});

it.each([
  ["切到后台", "interrupted"],
  ["点“说完了”", "done"],
  ["录满 3 分钟", "limit"],
] as const)("%s，一个字节都没录到：不存空录音，告诉用户没录到", async (_, why) => {
  FakeRecorder.tail = "";
  const { result, onSaved, onWriteFailed, onNotRecorded } = await record();
  act(() => (why === "interrupted" ? turn("hidden") : result.current.stop(why)));
  await waitFor(() => expect(onNotRecorded.mock.calls).toEqual([["empty", false]]));
  expect(track.stop).toHaveBeenCalled();
  expect(result.current.phase).toBe("idle");
  expect(onSaved).not.toHaveBeenCalled();
  expect(onWriteFailed).not.toHaveBeenCalled();
  expect(await listItems("alice")).toEqual([]);
});

it("开发模式（StrictMode）挂载两遍：照常录音", async () => {
  const { result, onNotRecorded } = open({ wrapper: StrictMode });
  await act(() => result.current.start());
  expect(result.current.phase).toBe("recording");
  expect(track.stop).not.toHaveBeenCalled();
  expect(onNotRecorded).not.toHaveBeenCalled();
});

/** 在照 WebKit 行为做的录音器上开始录（整段写，和 iPhone 一样）。 */
async function recordOnWebkit() {
  const stream = new WebkitStream();
  vi.stubGlobal("MediaRecorder", WebkitRecorder);
  getUserMedia.mockResolvedValue(stream);
  return { ...(await record()), track: stream.track };
}

async function expectAudioSaved() {
  const items = await listItems("alice");
  expect(items).toHaveLength(1);
  expect((await readAudio(items[0]))!.size).toBe(AUDIO.length);
}

it("WebKit，录音中按后退（卸载）：声音存下，然后才关麦克风", async () => {
  const { unmount, track, onSaved, onNotRecorded } = await recordOnWebkit();
  unmount();
  expect(track.readyState).toBe("live");
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({ reason: "left" });
  expect(track.readyState).toBe("ended");
  expect(onNotRecorded).not.toHaveBeenCalled();
  await expectAudioSaved();
});

it("WebKit，每秒一块时按后退：已经存的块和剩下的声音都在", async () => {
  Object.defineProperty(navigator, "userAgentData", { configurable: true, value: {} });
  const { unmount, track, onSaved } = await recordOnWebkit();
  act(() => track.recorder!.give(AUDIO.slice(0, 5)));
  unmount();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({
    reason: "left",
    item: { chunkCount: 2, state: "saved" },
  });
  expect(track.readyState).toBe("ended");
  await expectAudioSaved();
});

it("停了以后 stop 事件不来：3 秒后关麦克风，什么都不说；数据晚到照样存，时长算到停止那一刻", async () => {
  WebkitRecorder.silent = true;
  const { unmount, track, onSaved, onNotRecorded } = await recordOnWebkit();
  const began = Date.now();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    unmount();
    vi.advanceTimersByTime(STOP_WAIT_MS - 1);
    expect(track.readyState).toBe("live");
    vi.advanceTimersByTime(1);
    expect(track.readyState).toBe("ended");
  } finally {
    vi.useRealTimers();
  }
  expect(onSaved).not.toHaveBeenCalled();
  expect(onNotRecorded).not.toHaveBeenCalled();
  // 晚了一分钟才来。`stop()` 已经调用过，真的 WebKit 这时不再看轨道，声音还在。
  const now = vi.spyOn(Date, "now").mockReturnValue(began + 60_000);
  track.recorder!.deliver();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  now.mockRestore();
  expect(onSaved.mock.calls[0][0].durationMs).toBeLessThan(10_000);
  await expectAudioSaved();
});

it("WebKit，点了“说完了”、数据还没给就后退：声音照样存下，原因还是说完了", async () => {
  const { result, unmount, track, onSaved } = await recordOnWebkit();
  act(() => result.current.stop());
  unmount();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({ reason: "done" });
  expect(track.readyState).toBe("ended");
  await expectAudioSaved();
});

it("WebKit，先切到后台、数据还没给就卸载：原因还是被打断，不改成自己离开", async () => {
  const { unmount, track, onSaved } = await recordOnWebkit();
  act(() => turn("hidden"));
  unmount();
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({ reason: "interrupted" });
  expect(track.readyState).toBe("ended");
  await expectAudioSaved();
});

it("WebKit，按后退但写不进手机：整段录音交给“没存进手机”", async () => {
  const { unmount, onWriteFailed } = await recordOnWebkit();
  await resetDatabaseForTests();
  vi.stubGlobal("indexedDB", undefined);
  unmount();
  await waitFor(() => expect(onWriteFailed).toHaveBeenCalledTimes(1));
  expect(onWriteFailed.mock.calls[0][0].audio.size).toBe(AUDIO.length);
});

it("WebKit，来电关掉麦克风，`ended` 先到：声音存下", async () => {
  const { track, onSaved } = await recordOnWebkit();
  // 事件里先调用 `stop()`；真机上数据能不能赶在轨道结束前交出来没有验证，这里只守住顺序。
  act(() => track.onended?.());
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({ reason: "interrupted" });
  await expectAudioSaved();
});

it("WebKit，来电关掉麦克风，录音器先停：声音救不回来，不存空录音，说没录到", async () => {
  const { result, track, onSaved, onNotRecorded } = await recordOnWebkit();
  act(() => track.endedBySystem());
  await waitFor(() => expect(onNotRecorded.mock.calls).toEqual([["empty", false]]));
  await waitFor(() => expect(result.current.phase).toBe("idle"));
  expect(onSaved).not.toHaveBeenCalled();
  expect(await listItems("alice")).toEqual([]);
});

it("录音器自己停了但有声音（Chromium 来电）：照常存下，算被打断，不算说完了", async () => {
  const { recorder, onSaved } = await record();
  act(() => recorder.stop());
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(onSaved.mock.calls[0][0]).toMatchObject({ reason: "interrupted" });
});

it("录音中放弃：什么都不存，也不说没录到，麦克风关掉", async () => {
  const { result, track, onSaved, onNotRecorded } = await recordOnWebkit();
  await act(async () => void (await result.current.discard()));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(track.readyState).toBe("ended");
  expect(onSaved).not.toHaveBeenCalled();
  expect(onNotRecorded).not.toHaveBeenCalled();
});

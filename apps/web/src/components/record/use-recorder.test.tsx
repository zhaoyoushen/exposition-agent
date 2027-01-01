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
import { useRecorder } from "./use-recorder";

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
  const onCancelled = vi.fn();
  const { result, unmount } = renderHook(
    () => useRecorder({ getContext: () => CONTEXT, onSaved, onWriteFailed, onCancelled }),
    options,
  );
  return { result, unmount, onSaved, onWriteFailed, onCancelled };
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
  const { result, onCancelled } = await record();
  expect(getUserMedia).not.toHaveBeenCalled();
  expect(FakeRecorder.made).toBe(0);
  expect(onCancelled).toHaveBeenCalledTimes(1);
  expect(result.current.phase).toBe("idle");
});

it("等麦克风时切到后台：麦克风一打开就关掉，不录音，也不存", async () => {
  const { result, answer, onCancelled, onSaved } = await waitingForMicrophone();
  act(() => turn("hidden"));
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(FakeRecorder.made).toBe(0);
  expect(onCancelled).toHaveBeenCalledTimes(1);
  expect(result.current.phase).toBe("idle");
  expect(onSaved).not.toHaveBeenCalled();
  expect(await listItems("alice")).toEqual([]);
});

it("等麦克风时切到后台又回来：照常录音", async () => {
  const { result, answer, onCancelled } = await waitingForMicrophone();
  act(() => turn("hidden"));
  act(() => turn("visible"));
  await answer();
  expect(result.current.phase).toBe("recording");
  expect(FakeRecorder.last.state).toBe("recording");
  expect(track.stop).not.toHaveBeenCalled();
  expect(onCancelled).not.toHaveBeenCalled();
});

it("等麦克风时点“放弃这段录音”：麦克风一打开就关掉，不录音", async () => {
  const { result, answer, onCancelled } = await waitingForMicrophone();
  await act(async () => void (await result.current.discard()));
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(FakeRecorder.made).toBe(0);
  expect(result.current.phase).toBe("idle");
  // 界面已经由“放弃”那一下关掉了，不再通知第二次。
  expect(onCancelled).not.toHaveBeenCalled();
});

it("放弃以后麦克风才被拒绝：不再报错", async () => {
  const { result, refuse } = await waitingForMicrophone();
  await act(async () => void (await result.current.discard()));
  await refuse();
  expect(result.current.error).toBeNull();
});

it("等麦克风时离开录音屏（按后退也是这样）：麦克风一打开就关掉，不录音", async () => {
  const { unmount, answer, onCancelled } = await waitingForMicrophone();
  unmount();
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(FakeRecorder.made).toBe(0);
  expect(onCancelled).not.toHaveBeenCalled();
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
  const { result, onCancelled } = await record();
  expect(FakeRecorder.made).toBe(0);
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(onCancelled).toHaveBeenCalledTimes(1);
  expect(result.current.phase).toBe("idle");
});

it("刚开始就切到后台、一个字节都没录到：不存空录音，当作没录成", async () => {
  FakeRecorder.tail = "";
  const { result, onSaved, onWriteFailed, onCancelled } = await record();
  act(() => turn("hidden"));
  await waitFor(() => expect(onCancelled).toHaveBeenCalledTimes(1));
  expect(track.stop).toHaveBeenCalled();
  expect(result.current.phase).toBe("idle");
  expect(onSaved).not.toHaveBeenCalled();
  expect(onWriteFailed).not.toHaveBeenCalled();
  expect(await listItems("alice")).toEqual([]);
});

it("开发模式（StrictMode）挂载两遍：照常录音", async () => {
  const { result, onCancelled } = open({ wrapper: StrictMode });
  await act(() => result.current.start());
  expect(result.current.phase).toBe("recording");
  expect(track.stop).not.toHaveBeenCalled();
  expect(onCancelled).not.toHaveBeenCalled();
});

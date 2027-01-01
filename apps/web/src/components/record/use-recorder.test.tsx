/** 录音 hook 按浏览器选写入方式（EA-DEVICE-04）：麦克风和 MediaRecorder 是替身，IndexedDB 用 fake-indexeddb。 */
import "fake-indexeddb/auto";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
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
  static isTypeSupported = () => true;
  state = "inactive";
  mimeType: string;
  timeslice: number | undefined;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(_: unknown, options: { mimeType: string }) {
    this.mimeType = options.mimeType;
    FakeRecorder.last = this;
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
    this.give("tail");
    this.onstop?.();
  }
}

beforeEach(async () => {
  await resetDatabaseForTests();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const key of ["userAgentData", "mediaDevices"]) Reflect.deleteProperty(navigator, key);
});

async function record() {
  const onSaved = vi.fn();
  const onWriteFailed = vi.fn();
  const { result } = renderHook(() =>
    useRecorder({ getContext: () => CONTEXT, onSaved, onWriteFailed }),
  );
  await act(() => result.current.start());
  return { result, onSaved, onWriteFailed, recorder: FakeRecorder.last };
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

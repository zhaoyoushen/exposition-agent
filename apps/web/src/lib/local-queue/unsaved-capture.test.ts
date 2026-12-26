import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listItems, startRecording } from "./store";
import type { CaptureContext, LocalItem } from "./types";
import {
  discardUnsaved,
  dropUnsavedOfOthers,
  finishUnsaved,
  forgetUnsaved,
  getUnsaved,
  holdUnsaved,
  onUnsavedSaved,
  subscribeUnsaved,
  type UnsavedCapture,
} from "./unsaved-capture";

/* 没存进手机的录音什么时候清空、什么时候不清空（M1 item 197）。存储是 fake-indexeddb。 */
const context: CaptureContext = {
  ownerUserId: "user-1",
  teamId: "team-1",
  teamName: "展位团队",
  membershipEpoch: "epoch-1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
};
const capture = (draftId: string | null = null): UnsavedCapture => ({
  kind: "voice",
  context,
  path: "/record",
  exhibitionName: "春季展",
  draftId,
  firstSavedAt: 1000,
  audio: new Blob(["a"]),
  durationMs: 42_000,
  interrupted: false,
  typed: null,
});
const draft = () => startRecording(context, new Blob(["a"]), "audio/webm");

/** 浏览器这时关页面会不会先问。 */
const asksBeforeLeaving = () => {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

afterEach(() => forgetUnsaved());

describe("没存进手机的录音", () => {
  it("存着的时候关页面先问，存成以后不问；存成时先清空再通知页面", () => {
    const one = capture();
    const changed = vi.fn();
    const stop = subscribeUnsaved(changed);
    expect(asksBeforeLeaving()).toBe(false);
    holdUnsaved(one);
    expect(asksBeforeLeaving()).toBe(true);
    const heldWhenTold: unknown[] = [];
    const stopSaved = onUnsavedSaved((saved) => {
      heldWhenTold.push(getUnsaved());
      return saved === one;
    });
    const done = {
      kind: "saved",
      item: {} as LocalItem,
      interrupted: false,
      durationMs: 42_000,
    } as const;
    expect(finishUnsaved(one, done)).toBe(false);
    expect(heldWhenTold).toEqual([null]);
    expect(asksBeforeLeaving()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(2);
    // 没有一页认领、或采集那一页已经不在：告诉调用方还缺提示；`done` 为 null 时本来就不用提示。
    expect(finishUnsaved(capture(), done)).toBe(true);
    stopSaved();
    expect(finishUnsaved(one, done)).toBe(true);
    expect(finishUnsaved(one, null)).toBe(false);
    stop();
  });

  it("放弃：清空，存储里的半截草稿也删掉，别的内容不动", async () => {
    const half = await draft();
    const other = await draft();
    holdUnsaved(capture(half.id));
    await discardUnsaved();
    expect(getUnsaved()).toBeNull();
    expect((await listItems("user-1")).map((item) => item.id)).toEqual([other.id]);
  });

  it("换了账号就清空，但原账号存储里的草稿留着；同一个账号不清空", async () => {
    const half = await draft();
    const one = capture(half.id);
    holdUnsaved(one);
    dropUnsavedOfOthers("user-1");
    expect(getUnsaved()).toBe(one);
    dropUnsavedOfOthers("user-2");
    expect(getUnsaved()).toBeNull();
    expect((await listItems("user-1")).some((item) => item.id === half.id)).toBe(true);
  });
});

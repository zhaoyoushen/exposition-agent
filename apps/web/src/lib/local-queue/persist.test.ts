/** 第一次存下内容后申请持久存储（EA-DEVICE-04）：只申请一次，结果记进 meta，怎么失败都不影响存下。 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CaptureContext } from "./types";

const CONTEXT: CaptureContext = {
  ownerUserId: "alice",
  teamId: "team-a",
  teamName: "Nordwind 外贸",
  membershipEpoch: "e1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
};
const AUDIO = new Blob(["audio"], { type: "audio/mp4" });

type Store = typeof import("./store");
let store: Store;

/** 重新打开页面：模块里的状态从头开始，手机上的库还在。 */
async function openPage(): Promise<void> {
  vi.resetModules();
  store = await import("./store");
}

function browserPersist(persist: (() => unknown) | undefined): void {
  Object.defineProperty(navigator, "storage", {
    configurable: true,
    value: persist ? { persist } : undefined,
  });
}

const recorded = () => store.getMeta<boolean>("persist_result");

beforeEach(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  await openPage();
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "storage");
});

describe("申请持久存储", () => {
  it.each([true, false])("浏览器回答 %s：记下来，以后存下和重新打开都不再申请", async (answer) => {
    const persist = vi.fn(async () => answer);
    browserPersist(persist);
    await store.saveText(CONTEXT, "一");
    await vi.waitFor(async () => expect(await recorded()).toBe(answer));
    await store.saveText(CONTEXT, "二");
    await openPage();
    await store.saveText(CONTEXT, "三");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it.each<[string, (() => unknown) | undefined]>([
    ["拒绝（Promise 失败）", () => Promise.reject(new Error("denied"))],
    [
      "直接抛错",
      () => {
        throw new TypeError("persist");
      },
    ],
    ["没有这个接口", undefined],
  ])("%s：内容照样存下，记成没给", async (_, persist) => {
    browserPersist(persist);
    await store.saveText(CONTEXT, "内容");
    expect(await store.listItems("alice")).toHaveLength(1);
    await vi.waitFor(async () => expect(await recorded()).toBe(false));
  });

  it("一直不回答：照样存下，这次打开不重复申请，也不记结果", async () => {
    const persist = vi.fn(() => new Promise(() => undefined));
    browserPersist(persist);
    await store.saveText(CONTEXT, "一");
    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
    await store.saveText(CONTEXT, "二");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(await store.listItems("alice")).toHaveLength(2);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(await recorded()).toBeNull();
  });

  it.each<[string, () => Promise<unknown>]>([
    ["整段录音", () => store.replaceRecording(CONTEXT, null, AUDIO, 1000, Date.now())],
    ["停止时一次写入", () => store.saveRecording(CONTEXT, AUDIO, 1000)],
    ["名片", () => store.saveCard(CONTEXT, AUDIO)],
    [
      "分块录音说完了",
      async () => {
        const draft = await store.startRecording(CONTEXT, AUDIO, "audio/webm");
        await store.finishRecording(draft.id, 1000);
      },
    ],
  ])("%s存下后也申请", async (_, save) => {
    const persist = vi.fn(async () => true);
    browserPersist(persist);
    await save();
    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
  });

  it("没存成不申请", async () => {
    const persist = vi.fn(async () => true);
    browserPersist(persist);
    vi.stubGlobal("indexedDB", undefined);
    await expect(store.saveText(CONTEXT, "内容")).rejects.toThrow();
    expect(persist).not.toHaveBeenCalled();
  });
});

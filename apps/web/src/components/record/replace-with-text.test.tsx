import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  deleteItems,
  listAllItems,
  markTranscribeFailed,
  saveRecording,
} from "@/lib/local-queue/store";
import type { CaptureContext, LocalItem } from "@/lib/local-queue/types";
import { forgetUnsaved } from "@/lib/local-queue/unsaved-capture";
import { setLoginRefused } from "@/lib/login-refusal";
import { AUTH_STORAGE_KEY } from "@/lib/stored-session";
import type { CaptureBase } from "../device/device-queue";

/*
 * “改为打字”从页面存下（EA-M1A-03，架构师 PR #91 第二轮）：真的打字页、没存成的打字页和 `DeviceQueueProvider`，
 * 存储是 fake-indexeddb，服务器一直连不上，所以存下的都留在手机上可以看。
 */
vi.mock("../device/sync-panel", () => ({ SyncPanel: () => null }));
vi.mock("../device/deletion-notice", () => ({ DeletionNotice: () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/inbox",
}));
vi.mock("@/lib/local-queue/queue-api", () => ({
  queueApi: { me: () => Promise.reject({ status: 503 }), receipts: async () => [] },
}));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    auth: { getSession: async () => ({ data: { session: null } }) },
  }),
}));

const { DeviceQueueProvider, forgetDeviceSession, useDeviceQueue } =
  await import("../device/device-queue");
const { TypingScreen } = await import("./capture-flow");
const { UnsavedCaptureHost } = await import("./unsaved-capture-host");

const DAY_MS = 86_400_000;
const context: CaptureContext = {
  ownerUserId: "u",
  teamId: "t",
  teamName: "旧团队名",
  membershipEpoch: "e1",
  exhibitionId: "fair",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
  captureGroupId: "group",
};
/** 页面现在的登录：团队名是新的，展会已经换成别的。 */
const base = (epoch: string, teamId = "t"): CaptureBase =>
  ({
    userId: "u",
    teamId,
    teamName: "新团队名",
    epoch,
    exhibition: { id: "other-fair", timezone: "Europe/Paris" },
  }) as CaptureBase;

/** 浏览器里存着的登录；null 是已经退出。 */
function storedLogin(userId: string | null): void {
  if (userId === null) localStorage.removeItem(AUTH_STORAGE_KEY);
  else
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({ user: { id: userId }, expires_at: 9_000_000_000 }),
    );
}

beforeEach(() => {
  setLoginRefused(false);
  storedLogin("u");
});
afterEach(async () => {
  vi.restoreAllMocks();
  cleanup();
  forgetUnsaved();
  forgetDeviceSession();
  setLoginRefused(false);
  await deleteItems("u", () => true);
});

/** 一条存了 8 天、没认出文字的录音，和它的“改为打字”页；没存成时由外壳里的打字页接着显示，和应用里一样。 */
async function open(current: CaptureBase) {
  const old = await saveRecording(context, new Blob(["a"]), 1000, Date.now() - 8 * DAY_MS);
  await markTranscribeFailed(old.id, "no_speech");
  const done = vi.fn();
  window.history.replaceState(null, "", "/inbox");
  let queue!: ReturnType<typeof useDeviceQueue>;
  const Grab = () => {
    queue = useDeviceQueue();
    return null;
  };
  function Typing() {
    const [open, setOpen] = useState(true);
    if (!open) return null;
    const onDone = () => {
      done();
      setOpen(false);
    };
    return <TypingScreen target={old.target} replaces={old} onDone={onDone} />;
  }
  render(
    <DeviceQueueProvider base={current} ownerId="u" loginStamp="1">
      <Grab />
      <Typing />
      <UnsavedCaptureHost userId="u" />
    </DeviceQueueProvider>,
  );
  await waitFor(() => expect(queue.ready).toBe(true));
  return { old, done, replace: (text: string) => queue.replaceWithText(old, text) };
}

const type = (text: string) =>
  fireEvent.change(screen.getByLabelText("记录内容"), { target: { value: text } });
const saveButton = () => screen.getByRole("button", { name: "存下来" });
/** 录音原样还在，没有多出一条。 */
async function expectUntouched(old: LocalItem): Promise<void> {
  expect(await listAllItems()).toMatchObject([
    { id: old.id, text: null, state: "transcribe_failed", chunkCount: 1 },
  ]);
}

it("连点三次只有一条：展会和分组用原来的，团队名和 epoch 用现在的，期限从现在算", async () => {
  const { old, done } = await open(base("e2"));
  type("打的字");
  const button = saveButton();
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(done).toHaveBeenCalled());
  const all = await listAllItems();
  expect(all).toMatchObject([
    {
      ...context,
      teamName: "新团队名",
      membershipEpoch: "e2",
      captureKind: "text",
      text: "打的字",
      expiry: null,
    },
  ]);
  expect(all[0].id).not.toBe(old.id);
  expect(Date.now() - Date.parse(all[0].firstSavedAt)).toBeLessThan(60_000);
});

it("第一次没写进去：录音还在；再存一次，只有打的字这一条", async () => {
  const { old } = await open(base("e1"));
  type("打的字");
  const add = vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => {
    throw new DOMException("满了", "QuotaExceededError");
  });
  fireEvent.click(saveButton());
  await screen.findByRole("alert");
  expect(add).toHaveBeenCalled();
  await expectUntouched(old);

  add.mockRestore();
  fireEvent.click(saveButton());
  await waitFor(() => expect(screen.queryByLabelText("记录内容")).toBeNull());
  expect(await listAllItems()).toMatchObject([{ captureKind: "text", text: "打的字" }]);
});

it("现在在别的团队：用原来的团队和 epoch，不会传进别的团队", async () => {
  const { replace } = await open(base("x9", "other-team"));
  await act(() => replace("打的字"));
  expect(await listAllItems()).toMatchObject([
    { text: "打的字", teamId: "t", teamName: "旧团队名", membershipEpoch: "e1" },
  ]);
});

it.each([
  ["换成了别的账号", "bob"],
  ["已经退出", null],
])("别的标签页里%s：不存，录音不动", async (_, userId) => {
  const { old, replace } = await open(base("e1"));
  storedLogin(userId);
  await expect(replace("打的字")).rejects.toThrow();
  await expectUntouched(old);
});

it("登录在这一页上被拒绝、页面还留着：照样存下", async () => {
  const { replace } = await open(base("e1"));
  storedLogin(null);
  setLoginRefused(true);
  await act(() => replace("打的字"));
  expect(await listAllItems()).toMatchObject([{ captureKind: "text", text: "打的字" }]);
});

it("没存成以后再存也走同一个规则：还是别的账号就不存，换回来才存，用现在的 epoch", async () => {
  const { old } = await open(base("e2"));
  type("打的字");
  storedLogin("bob");
  fireEvent.click(saveButton());
  await screen.findByRole("alert");
  fireEvent.click(saveButton());
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  await screen.findByRole("alert");
  await expectUntouched(old);

  storedLogin("u");
  fireEvent.click(saveButton());
  await waitFor(() => expect(screen.queryByLabelText("记录内容")).toBeNull());
  expect(await listAllItems()).toMatchObject([{ text: "打的字", membershipEpoch: "e2" }]);
});

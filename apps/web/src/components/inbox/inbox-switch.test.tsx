import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deleteItems,
  listAllItems,
  markTranscribeFailed,
  saveCard,
  saveRecording,
} from "@/lib/local-queue/store";
import type { CaptureContext, LocalItem } from "@/lib/local-queue/types";
import { forgetUnsaved, getUnsaved } from "@/lib/local-queue/unsaved-capture";
import { AUTH_STORAGE_KEY } from "@/lib/stored-session";
import type { CaptureBase } from "../device/device-queue";

/*
 * 待处理里开着打字屏或名片面板时换了展会（EA-DEVICE-08）：先前点的切换、新建的展会这时才完成。
 * 清单照常换成新展会的，打字屏和名片面板不受影响，存下的还是原来那个展会的。
 * 页面、`DeviceQueueProvider` 和同步引擎是真的，存储是 fake-indexeddb；外壳和网络是替身。
 */
const fair = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: "2026-03-14",
  default_owner_name: null,
  can_edit: true,
});
const A = fair("fair-a", "甲展");
const B = fair("fair-b", "乙展");
const NEW = fair("fair-new", "刚新建的展会");
const shell = {
  status: "ready" as "ready" | "loading" | "error",
  error: "",
  offline: false,
  refused: false,
  current: A as typeof A | null,
  exhibitions: [A, B],
  me: { user_id: "u", data_flow: null },
  reload: () => undefined,
  setSwitcherOpen: () => undefined,
};
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
vi.mock("../device/sync-panel", async (original) => ({
  ...(await original<object>()),
  SyncPanel: () => null,
}));
vi.mock("../device/deletion-notice", () => ({ DeletionNotice: () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/inbox",
}));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }),
}));
vi.mock("@/lib/card-photo", async (original) => ({
  ...(await original<object>()),
  prepareCardPhoto: async () => new Blob(["new"], { type: "image/jpeg" }),
}));
/** 每个展会的待处理里有一位客户，名字就是展会编号：用来确认清单真的换了。 */
vi.mock("@/lib/pending-api", async (original) => ({
  ...(await original<object>()),
  loadPending: async (id: string) => ({
    retry: [],
    review: [],
    confirm: [
      {
        draft_id: `draft-${id}`,
        lead_id: `lead-${id}`,
        contact_name: `客户 ${id}`,
        company: null,
        created_at: "2026-03-12T08:58:00Z",
      },
    ],
    processing: [],
    notes_count: 0,
    needs_action: 1,
    exhibition_timezone: "Europe/Berlin",
  }),
}));
/** 服务器默认连不上，存下的都留在手机上可以看；`reachable` 时照常上传。 */
let reachable = false;
const submit = vi.fn<(conversation: string, body: unknown) => void>();
vi.mock("@/lib/local-queue/queue-api", () => ({
  queueApi: {
    me: async () => {
      if (!reachable) throw { status: 503 };
      return { userId: "u", epoch: "e1", teamId: "t" };
    },
    receipts: async () => [],
    notesConversation: async (exhibitionId: string) => `notes-${exhibitionId}`,
    recognizeCard: async () => "Lena Vogt",
    submit: async (conversation: string, body: unknown) => submit(conversation, body),
  },
}));

const { DeviceQueueProvider, forgetDeviceSession } = await import("../device/device-queue");
const { InboxHome } = await import("./inbox-home");

const context: CaptureContext = {
  ownerUserId: "u",
  teamId: "t",
  teamName: "展位团队",
  membershipEpoch: "e1",
  exhibitionId: A.id,
  exhibitionTimeZone: A.timezone,
  target: { kind: "inbox" },
  captureGroupId: "group",
};
const forLead: CaptureContext = {
  ...context,
  target: { kind: "lead", leadId: "lead-1", conversationId: "talk-1", leadName: "Marco" },
};

beforeEach(() => {
  reachable = false;
  submit.mockClear();
  Object.assign(shell, { status: "ready", error: "", current: A, exhibitions: [A, B] });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  window.history.replaceState(null, "", "/inbox");
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({ user: { id: "u" }, expires_at: 9_000_000_000 }),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  cleanup();
  forgetUnsaved();
  forgetDeviceSession();
  await deleteItems("u", () => true);
});

const tree = () => (
  <DeviceQueueProvider
    base={
      {
        userId: "u",
        teamId: "t",
        teamName: "展位团队",
        epoch: "e1",
        exhibition: shell.current && { id: shell.current.id, timezone: shell.current.timezone },
      } as CaptureBase
    }
    ownerId="u"
    loginStamp="1"
  >
    <InboxHome />
  </DeviceQueueProvider>
);

/** 打开待处理，点那一条失败内容的按钮。 */
async function open(old: LocalItem, action: "改为打字" | "重拍") {
  await markTranscribeFailed(old.id, "no_speech");
  const view = render(tree());
  fireEvent.click(await screen.findByRole("button", { name: action }));
  await screen.findByText(`客户 ${A.id}`);
  const change = async (patch: Partial<typeof shell>) => {
    Object.assign(shell, patch);
    view.rerender(tree());
    await act(async () => undefined);
  };
  /** 展会换了，并且清单真的换成了新展会的：原来那一条也不在清单里了。 */
  const switchTo = async (next: typeof A) => {
    await change({ current: next, exhibitions: [A, B, next] });
    await screen.findByText(`客户 ${next.id}`);
    expect(screen.queryByText(`客户 ${A.id}`)).toBeNull();
    expect(screen.queryByText(/^未命名客户/)).toBeNull();
  };
  return { change, switchTo };
}
const openTyping = async (from = context) => {
  const old = await saveRecording(from, new Blob(["a"]), 1000);
  return { old, ...(await open(old, "改为打字")) };
};
const openCard = async (from = context) => {
  const old = await saveCard(from, new Blob(["old"], { type: "image/jpeg" }));
  return { old, ...(await open(old, "重拍")) };
};

const box = () => screen.getByLabelText<HTMLTextAreaElement>("记录内容");
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "存下来" }));
const camera = () => screen.getByTestId<HTMLInputElement>("card-camera");
const panel = () => camera().closest("dialog")!;
const takePhoto = () =>
  fireEvent.change(camera(), { target: { files: [new File(["new"], "card.jpg")] } });
const failWrites = () =>
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => {
    throw new DOMException("满了", "QuotaExceededError");
  });

describe.each([
  ["切换到另一个展会", B],
  ["新建的展会成了当前展会", NEW],
])("%s", (_name, next) => {
  it("打字屏：同一个输入框，字、光标、焦点都不变", async () => {
    const { switchTo } = await openTyping();
    type("Marco 要两百块");
    const before = box();
    before.focus();
    before.setSelectionRange(3, 5);
    await switchTo(next);
    expect(box()).toBe(before);
    expect(before.isConnected).toBe(true);
    expect(before.value).toBe("Marco 要两百块");
    expect([before.selectionStart, before.selectionEnd]).toEqual([3, 5]);
    expect(document.activeElement).toBe(before);
  });

  it("名片面板：还是那一个，还开着", async () => {
    const { switchTo } = await openCard();
    const before = panel();
    expect(before.open).toBe(true);
    await switchTo(next);
    expect(panel()).toBe(before);
    expect(before.open).toBe(true);
  });

  it.each([
    ["待处理的", context],
    ["补充给客户的", forLead],
  ])("打字存下%s：展会、目标和组是原来的，代替那段录音", async (_kind, from) => {
    const { old, switchTo } = await openTyping(from);
    await switchTo(next);
    type("Marco 要两百块");
    save();
    await waitFor(() => expect(screen.queryByLabelText("记录内容")).toBeNull());
    const all = await listAllItems();
    expect(all).toMatchObject([{ ...from, captureKind: "text", text: "Marco 要两百块" }]);
    expect(all[0].id).not.toBe(old.id);
  });

  it.each([
    ["待处理的", context],
    ["补充给客户的", forLead],
  ])("重拍存下%s：展会、目标和组是原来的，代替那张名片", async (_kind, from) => {
    const { old, switchTo } = await openCard(from);
    await switchTo(next);
    takePhoto();
    await waitFor(() => expect(panel().open).toBe(false));
    const all = await listAllItems();
    const { captureGroupId } = old; // 名片的组由 `saveCard` 定
    expect(all).toMatchObject([{ ...from, captureGroupId, captureKind: "card", state: "saved" }]);
    expect(all[0].id).not.toBe(old.id);
  });

  it("没存进手机：交给外壳的那一份也是原来的展会", async () => {
    const typing = await openTyping(forLead);
    await typing.switchTo(next);
    type("Marco 要两百块");
    failWrites();
    save();
    await waitFor(() => expect(getUnsaved()).toHaveLength(1));
    expect(getUnsaved()[0]).toMatchObject({
      kind: "text",
      context: forLead,
      typed: "Marco 要两百块",
      replaces: { id: typing.old.id },
    });
  });

  it("重拍没存进手机：交给外壳的那一份也是原来的展会", async () => {
    const card = await openCard(forLead);
    await card.switchTo(next);
    failWrites();
    takePhoto();
    await waitFor(() => expect(getUnsaved()).toHaveLength(1));
    expect(getUnsaved()[0]).toMatchObject({
      kind: "card",
      context: { ...forLead, captureGroupId: card.old.captureGroupId },
      replace: { id: card.old.id },
      textReplaces: { id: card.old.id },
    });
  });
});

describe("换了展会以后不用切回去，照常上传到原来的展会", () => {
  it("打的字", async () => {
    const { switchTo } = await openTyping();
    await switchTo(B);
    type("Marco 要两百块");
    reachable = true;
    submit.mockImplementation((_id, body) => body);
    save();
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]).toMatchObject([
      `notes-${A.id}`,
      { content: "Marco 要两百块", capture_kind: "text" },
    ]);
    await waitFor(async () => expect(await listAllItems()).toEqual([]));
  });

  it("重拍的名片", async () => {
    const { switchTo } = await openCard();
    await switchTo(B);
    reachable = true;
    takePhoto();
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    expect(submit.mock.calls[0]).toMatchObject([
      `notes-${A.id}`,
      { content: "Lena Vogt", capture_kind: "card" },
    ]);
    await waitFor(async () => expect(await listAllItems()).toEqual([]));
  });
});

it.each([
  ["外壳重新读取", { status: "loading" }],
  ["外壳没读到", { status: "error" }],
  ["没有当前展会了", { current: null }],
] as const)("%s：打字屏留着，字还在", async (_name, patch) => {
  const { change } = await openTyping();
  type("Marco 要两百块");
  const before = box();
  await change(patch);
  expect(screen.queryByText(`客户 ${A.id}`)).toBeNull();
  expect(box()).toBe(before);
  expect(before.value).toBe("Marco 要两百块");
});

it.each([
  ["外壳重新读取", { status: "loading" }],
  ["外壳没读到", { status: "error" }],
  ["没有当前展会了", { current: null }],
] as const)("%s：名片面板还开着", async (_name, patch) => {
  const { change } = await openCard();
  const before = panel();
  await change(patch);
  expect(screen.queryByText(`客户 ${A.id}`)).toBeNull();
  expect(panel()).toBe(before);
  expect(before.open).toBe(true);
});

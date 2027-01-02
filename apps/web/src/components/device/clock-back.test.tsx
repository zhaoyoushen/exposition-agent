import "fake-indexeddb/auto";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  deleteItems,
  listAllItems,
  markTranscribeFailed,
  saveRecording,
  saveText,
} from "@/lib/local-queue/store";
import type { CaptureContext } from "@/lib/local-queue/types";
import type { CaptureBase } from "./device-queue";

/*
 * 手机时钟往回跳（QA 2027-01-01）：真的 `DeviceQueueProvider` 和它的定时器。引擎在建好时记下 `Date.now`，
 * 所以先换掉 `Date.now` 再加载，页面和引擎看到的是同一个会跳的时钟，和真手机一样。
 */
const clock = vi.hoisted(() => {
  const real = Date.now;
  const shared = { offset: 0 };
  Date.now = () => real() + shared.offset;
  return shared;
});
const server = { me: 0, sent: 0, error: null as unknown };
const send = async () => {
  server.sent += 1;
  if (server.error) throw server.error;
};
vi.mock("./sync-panel", () => ({ SyncPanel: () => null }));
vi.mock("./deletion-notice", () => ({ DeletionNotice: () => null }));
vi.mock("@/lib/local-queue/queue-api", () => ({
  queueApi: {
    me: async (userId: string) => {
      server.me += 1;
      return { userId, epoch: "e", teamId: "t" };
    },
    notesConversation: async () => "notes",
    submit: send,
    transcribe: async () => {
      await send();
      return "转写";
    },
    receipts: async () => [],
  },
}));
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    auth: { getSession: async () => ({ data: { session: { user: { id: "u" } } } }) },
  }),
}));
const { DeviceQueueProvider, forgetDeviceSession } = await import("./device-queue");

const DAY_MS = 86_400_000;
const base = {
  userId: "u",
  teamId: "t",
  teamName: "团队",
  epoch: "e",
  exhibition: { id: "fair", timezone: "Europe/Berlin" },
} as CaptureBase;
const context: CaptureContext = {
  ownerUserId: "u",
  teamId: "t",
  teamName: "团队",
  membershipEpoch: "e",
  exhibitionId: "fair",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
};
const pause = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

afterEach(async () => {
  cleanup();
  forgetDeviceSession();
  clock.offset = 0;
  await deleteItems("u", () => true);
});

const BUSY = { status: 503 };
it.each([
  ["没到期的，往回跳 1 小时", "text", DAY_MS / 24, BUSY],
  ["没到期的，往回跳 3 天", "text", 3 * DAY_MS, BUSY],
  ["没到期的，往回跳 40 天", "text", 40 * DAY_MS, BUSY],
  ["到期的录音，往回跳 3 天", "voice", 3 * DAY_MS, BUSY],
  ["到期的文字，往回跳 40 天", "old-text", 40 * DAY_MS, BUSY],
  ["429 的等待，往回跳 40 天", "text", 40 * DAY_MS, { status: 429, retryAfter: 600 }],
] as const)("%s：不反复读 /me，回到前台就再试", async (_, kind, back, error) => {
  Object.assign(server, { me: 0, sent: 0, error });
  if (kind !== "voice")
    await saveText(context, "x", Date.now() - (kind === "text" ? 0 : 20 * DAY_MS));
  else {
    const item = await saveRecording(context, new Blob(["a"]), 1000, Date.now() - 20 * DAY_MS);
    await markTranscribeFailed(item.id, "failed");
  }
  render(
    <DeviceQueueProvider base={base} ownerId="u" loginStamp="1">
      <i />
    </DeviceQueueProvider>,
  );
  await waitFor(() => expect(server.sent).toBe(1));
  await pause(100);

  // 时钟跳回去，页面重新算一次定时（切到前台）：这次再试还是失败，之后安静地等 5 秒退避。
  const before = server.me;
  clock.offset = -back;
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => expect(server.sent).toBe(2));
  await pause(1000);
  expect(server.me - before).toBeLessThanOrEqual(2);

  server.error = null;
  clock.offset += 601_000;
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(async () => expect(await listAllItems()).toEqual([]));
});

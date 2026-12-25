import "fake-indexeddb/auto";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteItems, markRejected, saveText } from "@/lib/local-queue/store";
import type { CaptureContext } from "@/lib/local-queue/types";

/*
 * 外壳还没读到（或没读成）/me 时的队列：手机上的内容按登录会话的账号照样数得出来，
 * 只是不上传。存储是 fake-indexeddb，走真实的读写代码。
 */
vi.mock("./sync-panel", () => ({ SyncPanel: () => null }));
vi.mock("./deletion-notice", () => ({ DeletionNotice: () => null }));
const store = await import("@/lib/local-queue/store");
const { DeviceQueueProvider, useDeviceQueue } = await import("./device-queue");

const USER = "user-1";
const context = (ownerUserId: string): CaptureContext => ({
  ownerUserId,
  teamId: "team-1",
  teamName: "展位团队",
  membershipEpoch: "epoch-1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
});

const reload = vi.fn();
function Probe() {
  const queue = useDeviceQueue();
  return (
    <button onClick={() => void queue.syncNow()}>
      {`${queue.ready ? "读完" : "没读"} ${JSON.stringify(queue.sync)}`}
    </button>
  );
}
const open = () =>
  render(
    <DeviceQueueProvider base={null} ownerId={USER} reloadAccount={reload}>
      <Probe />
    </DeviceQueueProvider>,
  );
const shows = (text: string) =>
  waitFor(() => expect(screen.getByRole("button").textContent).toBe(text));

beforeEach(async () => {
  reload.mockClear();
  await deleteItems(USER, () => true);
  await deleteItems("someone-else", () => true);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("没有 /me 时的同步状态", () => {
  it("手机上有没上传的内容 → N 条未上传；读完之前不说“已全部上传”", async () => {
    await saveText(context(USER), "第一条");
    await saveText(context(USER), "第二条");
    open();
    expect(screen.getByRole("button").textContent).toBe("没读 null");
    await shows('读完 {"kind":"pending","count":2}');
  });

  it("有被拒绝的内容 → N 条无法上传", async () => {
    const item = await saveText(context(USER), "第一条");
    await markRejected(item.id, "server", "X");
    open();
    await shows('读完 {"kind":"failed","count":1}');
  });

  it("这个账号一条都没有 → 已全部上传（别的账号的内容不算在这个账号里）", async () => {
    await saveText(context("someone-else"), "别人的");
    open();
    await shows('读完 {"kind":"synced"}');
  });

  it("手机存储读不出来、数不出有几条 → 不给状态，不说“已全部上传”", async () => {
    vi.spyOn(store, "listItems").mockRejectedValue(new Error("blocked"));
    open();
    await shows("读完 null");
  });

  it("“立即同步”先重新读取账号", async () => {
    await saveText(context(USER), "第一条");
    open();
    await shows('读完 {"kind":"pending","count":1}');
    await userEvent.click(screen.getByRole("button"));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

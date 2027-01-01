import "fake-indexeddb/auto";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onCountsChanged } from "@/lib/counts-changed";
import {
  deleteItems,
  markRejected,
  markTranscribeFailed,
  removeUploaded,
  retryTranscription,
  saveText,
} from "@/lib/local-queue/store";
import type { CaptureContext } from "@/lib/local-queue/types";
import { setLoginRefused } from "@/lib/login-refusal";

/*
 * 外壳还没读到（或没读成）/me 时的队列：手机上的内容按登录会话的账号照样数得出来，
 * 只是不上传。存储是 fake-indexeddb，走真实的读写代码。
 */
vi.mock("./sync-panel", () => ({ SyncPanel: () => null }));
// 同步引擎的网络操作换成替身（只有给了 `base` 的用例才会同步）；登录会话是 USER，`login.session` 可以改成读不到。
const me = vi.fn();
const submit = vi.fn(async () => ({}));
vi.mock("@/lib/local-queue/queue-api", () => ({
  queueApi: {
    me: (owner: string) => me(owner),
    notesConversation: async () => "notes-1",
    submit: () => submit(),
    receipts: async () => [],
  },
}));
const signedIn = { user: { id: "user-1" } };
const login = { session: signedIn as typeof signedIn | null };
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({
    auth: { getSession: async () => ({ data: { session: login.session } }) },
  }),
}));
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

describe("登录还没恢复或被拒绝（EA-M1A-04）", () => {
  const base = {
    userId: USER,
    teamId: "team-1",
    teamName: "展位团队",
    epoch: "epoch-1",
    exhibition: { id: "fair-1", timezone: "Europe/Berlin" },
  };
  const page = (loginStamp: string | null) => (
    <DeviceQueueProvider base={base} ownerId={USER} loginStamp={loginStamp}>
      <Probe />
    </DeviceQueueProvider>
  );
  const answer = { userId: USER, epoch: "epoch-1", teamId: "team-1" };
  afterEach(() => {
    setLoginRefused(false);
    login.session = signedIn;
  });
  beforeEach(() => {
    me.mockReset();
    submit.mockClear();
  });

  it("换到新登录：马上同步，不等每 60 秒的检查", async () => {
    await saveText(context(USER), "Marco");
    me.mockRejectedValue({ status: 0, code: "SESSION_UNREACHABLE" });
    const view = render(page("t1"));
    await shows('读完 {"kind":"pending","count":1}');
    await waitFor(() => expect(me).toHaveBeenCalled());
    me.mockResolvedValue(answer);
    view.rerender(page("t2"));
    await shows('读完 {"kind":"synced"}');
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("提交没有回应、这时也读不到登录：换到新登录马上同步", async () => {
    await saveText(context(USER), "Marco");
    me.mockResolvedValue(answer);
    submit.mockImplementationOnce(async () => {
      login.session = null;
      throw { status: 0, code: "NETWORK" };
    });
    const view = render(page("t1"));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await shows('读完 {"kind":"pending","count":1}');
    login.session = signedIn;
    view.rerender(page("t2"));
    await shows('读完 {"kind":"synced"}');
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("到期内容没传上，恢复联网：马上再试，不等退避（EA-M1A-03）", async () => {
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
    await saveText(context(USER), "Marco", old);
    me.mockResolvedValue(answer);
    submit.mockImplementationOnce(async () => {
      throw { status: 503 };
    });
    render(page("t1"));
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    await shows('读完 {"kind":"pending","count":1}');
    window.dispatchEvent(new Event("online"));
    await shows('读完 {"kind":"synced"}');
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("登录一直有效，只是换了新令牌：不多同步一次（QA D-1）", async () => {
    await saveText({ ...context(USER), membershipEpoch: "old-epoch" }, "Marco");
    me.mockResolvedValue(answer);
    const view = render(page("t1"));
    await shows('读完 {"kind":"failed","count":1}');
    view.rerender(page("t2"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(me).toHaveBeenCalledTimes(1);
  });

  it("本机账号：别的账号满 7 天的内容先不删；登录恢复后才删", async () => {
    await saveText(context("someone-else"), "别人的", Date.now() - 8 * 24 * 3600_000);
    me.mockRejectedValue({ status: 0, code: "SESSION_UNREACHABLE" });
    await saveText(context(USER), "Marco");
    const view = render(page(null));
    await waitFor(() => expect(me).toHaveBeenCalled());
    expect(await store.listItems("someone-else")).toHaveLength(1);
    me.mockResolvedValue(answer);
    view.rerender(page("t1"));
    await waitFor(async () => expect(await store.listItems("someone-else")).toEqual([]));
  });

  it("被拒绝以后页面还留着：不同步", async () => {
    setLoginRefused(true);
    await saveText(context(USER), "Marco");
    render(page(null));
    await shows('读完 {"kind":"pending","count":1}');
    await userEvent.click(screen.getByRole("button"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(me).not.toHaveBeenCalled();
    expect(await store.listItems(USER)).toHaveLength(1);
  });

  it("被拒绝时什么都没发过，同一页重新登录：马上同步", async () => {
    setLoginRefused(true);
    me.mockResolvedValue(answer);
    await saveText(context(USER), "Marco");
    const view = render(page(null));
    await shows('读完 {"kind":"pending","count":1}');
    setLoginRefused(false);
    view.rerender(page("t1"));
    await shows('读完 {"kind":"synced"}');
  });
});

describe("同步读到的数据去向交给外壳（EA-17 验收 8）", () => {
  const base = {
    userId: USER,
    teamId: "team-1",
    teamName: "展位团队",
    epoch: "epoch-1",
    exhibition: { id: "fair-1", timezone: "Europe/Berlin" },
  };
  const flow = {
    transcription: { recipient: "own_server", name: "", outside_mainland_china: false },
    extraction: { recipient: "third_party", name: "Acme", outside_mainland_china: true },
  } as const;
  const mount = (onDataFlow: (value: unknown) => void) =>
    render(
      <DeviceQueueProvider base={base} onDataFlow={onDataFlow}>
        <Probe />
      </DeviceQueueProvider>,
    );

  it("有内容要传：同步读 /me，读到的数据去向交给 onDataFlow，内容照常传走", async () => {
    me.mockResolvedValue({ userId: USER, epoch: "epoch-1", teamId: "team-1", dataFlow: flow });
    await saveText(context(USER), "第一条");
    const learned = vi.fn();
    mount(learned);
    await waitFor(() => expect(learned).toHaveBeenCalledWith(flow));
    await shows('读完 {"kind":"synced"}');
  });

  it("旧服务器的 /me 没有 data_flow：不调用", async () => {
    me.mockResolvedValue({ userId: USER, epoch: "epoch-1", teamId: "team-1" });
    await saveText(context(USER), "第一条");
    const learned = vi.fn();
    mount(learned);
    await shows('读完 {"kind":"synced"}');
    expect(learned).not.toHaveBeenCalled();
  });
});

describe("用手机上的副本打开，之后读到了 /me（EA-M1A-01）", () => {
  const base = {
    userId: USER,
    teamId: "team-1",
    teamName: "展位团队",
    epoch: "epoch-1",
    exhibition: { id: "fair-1", timezone: "Europe/Berlin" },
  };
  const tree = (fromSnapshot: boolean) => (
    <DeviceQueueProvider base={base} fromSnapshot={fromSnapshot}>
      <Probe />
    </DeviceQueueProvider>
  );

  it("断网时开始的那一轮还在等超时：等它结束，马上再同步一轮，不等 60 秒", async () => {
    let timeout = () => {};
    me.mockReset();
    me.mockImplementationOnce(
      () => new Promise((_, reject) => (timeout = () => reject({ status: 0, code: "TIMEOUT" }))),
    );
    me.mockResolvedValue({ userId: USER, epoch: "epoch-1", teamId: "team-1" });
    await saveText(context(USER), "第一条");
    const view = render(tree(true));
    await waitFor(() => expect(me).toHaveBeenCalledTimes(1));
    view.rerender(tree(false));
    timeout();
    await shows('读完 {"kind":"synced"}');
    expect(me).toHaveBeenCalledTimes(2);
  });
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

describe("手机上的内容变了，通知重新读取首页数字和角标（EA-FIX-01）", () => {
  const base = {
    userId: USER,
    teamId: "team-1",
    teamName: "展位团队",
    epoch: "epoch-1",
    exhibition: { id: "fair-1", timezone: "Europe/Berlin" },
  };
  const heard = vi.fn();
  let stop = () => {};
  beforeEach(() => {
    heard.mockClear();
    stop = onCountsChanged(heard);
  });
  afterEach(() => {
    stop();
    submit.mockReset();
    submit.mockImplementation(async () => ({}));
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 80));

  it("一轮里传上去 3 条：全部传完后通知一次，不是每条一次，传完以前不通知", async () => {
    me.mockResolvedValue({ userId: USER, epoch: "epoch-1", teamId: "team-1" });
    for (const text of ["一", "二", "三"]) await saveText(context(USER), text);
    let finishLast = () => {};
    submit
      .mockImplementationOnce(async () => ({}))
      .mockImplementationOnce(async () => ({}))
      .mockImplementationOnce(() => new Promise((resolve) => (finishLast = () => resolve({}))));
    render(
      <DeviceQueueProvider base={base}>
        <Probe />
      </DeviceQueueProvider>,
    );
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(3));
    await settle();
    expect(heard).not.toHaveBeenCalled();
    finishLast();
    await shows('读完 {"kind":"synced"}');
    await settle();
    expect(heard.mock.calls).toEqual([["queue"]]);
  });

  it("变成需要重试、不再是需要重试、别的标签页传完：各通知一次；刚存下不通知", async () => {
    open();
    await shows('读完 {"kind":"synced"}');
    const item = await saveText(context(USER), "第一条");
    await settle();
    expect(heard).toHaveBeenCalledTimes(0);
    await markTranscribeFailed(item.id, "failed");
    await waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    await retryTranscription(item.id);
    await waitFor(() => expect(heard).toHaveBeenCalledTimes(2));
    await removeUploaded(item.id);
    await waitFor(() => expect(heard).toHaveBeenCalledTimes(3));
    await settle();
    expect(heard).toHaveBeenCalledTimes(3);
  });
});

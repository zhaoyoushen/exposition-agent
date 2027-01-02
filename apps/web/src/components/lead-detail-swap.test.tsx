/**
 * 客户页开着“补充一条”时，轮询读到新的整理结果，页面整块换掉（EA-DEVICE-07，从 QA 的用例开始）。
 * 真的 `LeadDetail`、打字屏、录音屏和名片面板；后端、外壳、麦克风和 MediaRecorder 是替身。
 */
import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { onCountsChanged } from "@/lib/counts-changed";
import { showFlashNotice, takeFlashNotice } from "@/lib/flash-notice";
import { clearDeletedLeads, deletedLeads } from "@/lib/lead-list";
import { resetDatabaseForTests } from "@/lib/local-queue/db";

const dataFlow = {
  transcription: { recipient: "own_server", name: "", outside_mainland_china: false },
  extraction: { recipient: "third_party", name: "OpenRouter", outside_mainland_china: true },
  card: { recipient: "third_party", name: "OpenRouter", outside_mainland_china: true },
};
const shell = {
  status: "ready",
  current: null,
  userId: "user-1",
  refused: false,
  me: { user_id: "user-1", data_flow: dataFlow },
  switchExhibition: async () => undefined,
  goLogin: () => undefined,
};
vi.mock("./shell/shell-provider", () => ({ useShell: () => shell }));

const CONTEXT = {
  ownerUserId: "user-1",
  teamId: "team-1",
  membershipEpoch: "e1",
  exhibitionId: "e-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "lead", leadId: "lead-1", conversationId: "c-1", leadName: null },
};
const saveTyped = vi.fn();
const queue = {
  items: [],
  online: true,
  inFlight: null,
  userId: "user-1",
  captureContext: () => CONTEXT,
  kick: vi.fn(),
  saveTyped,
};
vi.mock("./device/device-queue", () => ({ useDeviceQueue: () => queue }));
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/leads/lead-1",
  useSearchParams: () => new URLSearchParams(),
}));
const api = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string, init?: RequestInit) => api(path, init),
}));
const { LeadDetail } = await import("./lead-detail");
const { FlashNotice } = await import("./shell/flash-notice");

const stopped = vi.fn();
/** 一直在录；停止时交出 `tail`，空串就是没录到。 */
class FakeRecorder {
  static tail = "";
  static isTypeSupported = () => true;
  state = "inactive";
  mimeType = "audio/mp4";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    this.state = "recording";
  }
  stop() {
    stopped();
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob([FakeRecorder.tail]) });
    this.onstop?.();
  }
}

const FIELDS = { contact_name: "Marco", company: "Casa Brisa" };
const draft = (id: string) => ({
  id,
  revision: 1,
  can_edit: true,
  status: "pending",
  ai_candidate_data: FIELDS,
  candidate_data: FIELDS,
});
const lead = (state: "processing" | "idle", patch: object = {}) => ({
  id: "lead-1",
  exhibition_id: "e-1",
  exhibition_name: "春季家居展",
  exhibition_timezone: "Europe/Berlin",
  conversation_id: "c-1",
  version: 0,
  confirmed_data: null,
  draft: null,
  older_messages_before: null,
  messages: [],
  processing: {
    state,
    count: state === "processing" ? 1 : 0,
    run_id: null,
    error_code: null,
    failure_kind: null,
    has_pending_draft: false,
  },
  ...patch,
});
const confirmed = { confirmed_data: FIELDS, version: 1 };

/** 每一种都会把页面换成另一棵界面。 */
const SWAPS = [
  ["第一份整理结果到了", lead("processing"), lead("idle", { draft: draft("d-1") })],
  [
    "换成了新的一份草稿",
    lead("processing", { draft: draft("d-1") }),
    lead("idle", { draft: draft("d-2") }),
  ],
  [
    "已确认的客户，来了新草稿",
    lead("processing", confirmed),
    lead("idle", { ...confirmed, draft: draft("d-3") }),
  ],
  [
    "同事确认了，草稿没了",
    lead("processing", { draft: draft("d-1") }),
    lead("processing", confirmed),
  ],
] as const;

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** IndexedDB 的替身用真的 setImmediate，假时钟推不动它。 */
const idle = () =>
  act(async () => {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  });
const tap = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const box = () => screen.getByLabelText<HTMLTextAreaElement>("记录内容");
const h1 = () => document.querySelector("main h1")!;
const TEXT = "Marco 要两百块砧板";
const SAVED = "已存到手机，联网后自动补充给这位客户。";
const EMPTY = "刚才那段没录到，没有存下。请再录一次，或打字记录。";

async function openLead(before: object) {
  api.mockResolvedValue(before);
  render(<LeadDetail leadId="lead-1" />);
  await pass(50);
}
/** 下一次轮询读到 `after`，并且页面真的换了一棵（标题是新的元素），不然测的不是这件事。 */
async function swapTo(after: object) {
  const old = h1();
  api.mockResolvedValue(after);
  await pass(4_100);
  expect(old.isConnected).toBe(false);
}
async function startTyping() {
  tap("打字");
  await pass(50);
  fireEvent.change(box(), { target: { value: TEXT } });
  box().setSelectionRange(3, 5);
}
async function startRecording() {
  tap("录音");
  await idle();
  tap("知道了，开始录音");
  await idle();
  expect(screen.getByRole("button", { name: "说完了" })).toHaveProperty("disabled", false);
}

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  takeFlashNotice();
  await resetDatabaseForTests();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const track = { stop: vi.fn(), readyState: "live" };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }),
    },
  });
  // jsdom 没有 <dialog> 的打开和关闭。
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  FakeRecorder.tail = "";
  stopped.mockReset();
  saveTyped.mockReset().mockResolvedValue({ id: "item-1" });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

describe.each(SWAPS)("%s", (_name, before, after) => {
  it("正在打字：还是同一个输入框，字、光标和焦点都没动", async () => {
    await openLead(before);
    await startTyping();
    const input = box();
    await swapTo(after);
    expect(box()).toBe(input);
    expect(input.value).toBe(TEXT);
    expect([input.selectionStart, input.selectionEnd]).toEqual([3, 5]);
    expect(document.activeElement).toBe(input);
  });

  it("正在录音：没有被停下，录音屏还是同一个", async () => {
    await openLead(before);
    await startRecording();
    const view = screen.getByRole("dialog", { name: "正在录音" });
    await swapTo(after);
    expect(stopped).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "正在录音" })).toBe(view);
  });

  it("拍名片的面板开着：还开着", async () => {
    await openLead(before);
    tap("拍名片");
    await idle();
    const input = screen.getByTestId("card-camera");
    await swapTo(after);
    expect(screen.getByTestId("card-camera")).toBe(input);
    expect(input.closest("dialog")!.open).toBe(true);
  });
});

it("存下以后：新的整理结果马上在，“已存到手机”显示满 4 秒", async () => {
  await openLead(SWAPS[0][1]);
  await startTyping();
  await swapTo(SWAPS[0][2]);
  tap("存下来");
  await pass(0);
  expect(saveTyped.mock.calls[0][0]).toBe(TEXT);
  expect(screen.queryByLabelText("记录内容")).toBeNull();
  expect(screen.getByRole("button", { name: "确认客户资料" })).toBeTruthy();
  await pass(3_900);
  expect(screen.getByText(SAVED)).toBeTruthy();
  await pass(200);
  expect(screen.queryByText(SAVED)).toBeNull();
});

it("关掉以后页面才换：“已存到手机”照样显示满 4 秒", async () => {
  await openLead(SWAPS[0][1]);
  await pass(2_500); // 离下一次轮询不到 2 秒
  await startTyping();
  tap("存下来");
  await pass(0);
  const old = h1();
  api.mockResolvedValue(SWAPS[0][2]);
  await pass(3_900);
  expect(old.isConnected).toBe(false);
  expect(screen.getByText(SAVED)).toBeTruthy();
  await pass(200);
  expect(screen.queryByText(SAVED)).toBeNull();
});

it("没录到：页面换了以后还在，点“知道了”才消失", async () => {
  await openLead(SWAPS[0][1]);
  await startRecording();
  await swapTo(SWAPS[0][2]);
  tap("说完了");
  await idle();
  await pass(10_000);
  expect(screen.getByText(EMPTY)).toBeTruthy();
  tap("知道了");
  expect(screen.queryByText(EMPTY)).toBeNull();
});

it("同事删了这位客户（读取 404）：打字屏留着，还能存进手机", async () => {
  await openLead(SWAPS[0][1]);
  await startTyping();
  const input = box();
  api.mockRejectedValue(new ApiError("客户不存在。", 404, undefined, "LEAD_NOT_FOUND"));
  await pass(13_000);
  expect(box()).toBe(input);
  expect(input.value).toBe(TEXT);
  tap("存下来");
  await pass(0);
  expect(saveTyped.mock.calls[0][0]).toBe(TEXT);
  expect(screen.getByText(SAVED)).toBeTruthy();
});

/**
 * 确认成功会离开这一页，开着的打字屏、录音屏会一起关掉：确认期间三个按钮都不能点；反过来，它们开着时
 * 不开始确认（架构师，PR #99 评审第 1 条；QA 的“几乎同时点”）。
 */
describe("正在确认时不让补充", () => {
  const REVIEW = lead("processing", { draft: draft("d-1") });
  const ENTRIES = ["录音", "打字", "拍名片"];
  const TIMEOUT = () => new ApiError("连接超时，请重试。", 0, undefined, "TIMEOUT");
  let current: object;
  let answer: { ok: (value?: unknown) => Promise<void>; fail: (error: Error) => Promise<void> };
  let receipts: () => Promise<unknown>;
  const confirms = () => api.mock.calls.filter(([path]) => path.endsWith("/confirm")).length;
  const disabled = () =>
    ENTRIES.map((name) => screen.getByRole<HTMLButtonElement>("button", { name }).disabled);
  const ALL = [true, true, true];
  const NONE = [false, false, false];

  beforeEach(async () => {
    current = REVIEW;
    receipts = async () => ({ accepted: [] });
    router.push.mockReset();
    api.mockReset().mockImplementation((path) => {
      if (path === "/sync/receipts") return receipts();
      if (!path.endsWith("/confirm")) return Promise.resolve(current);
      return new Promise((resolve, reject) => {
        answer = {
          ok: (value = {}) => act(async () => resolve(value)),
          fail: (error) => act(async () => reject(error)),
        };
      });
    });
    render(<LeadDetail leadId="lead-1" />);
    await pass(50);
    expect(disabled()).toEqual(NONE);
  });

  it("没回来时都不能点，说明文字不变；成功以后页面还在，也不放开", async () => {
    tap("确认客户资料");
    expect(disabled()).toEqual(ALL);
    tap("打字"); // 紧接着点：打不开
    expect(screen.queryByLabelText("记录内容")).toBeNull();
    expect(screen.getByText("存到手机后自动上传，补充给这位客户，不用等。")).toBeTruthy();
    expect(screen.queryByText(/请先保存正在编辑的草稿/)).toBeNull();
    await answer.ok();
    await pass(1_000);
    expect(router.push).toHaveBeenCalledWith("/inbox");
    expect(disabled()).toEqual(ALL);
  });

  it("被拒绝：恢复可点", async () => {
    tap("确认客户资料");
    await answer.fail(new ApiError("不能确认。", 403, undefined, "FORBIDDEN"));
    expect(disabled()).toEqual(NONE);
  });

  it("超时，查询说没有处理：恢复可点", async () => {
    tap("确认客户资料");
    await answer.fail(TIMEOUT());
    await pass(0);
    expect(disabled()).toEqual(NONE);
  });

  it("超时，查询也超时：恢复可点；“重新核对”期间又不能点，查到成功就不放开", async () => {
    receipts = () => Promise.reject(TIMEOUT());
    tap("确认客户资料");
    await answer.fail(TIMEOUT());
    await pass(0);
    expect(disabled()).toEqual(NONE);
    let found!: (value: unknown) => void;
    receipts = () => new Promise((resolve) => (found = resolve));
    tap("重新核对");
    expect(disabled()).toEqual(ALL);
    const body = api.mock.calls.findLast(([path]) => path === "/sync/receipts")![1]!.body as string;
    await act(async () => found({ accepted: JSON.parse(body).client_ids }));
    expect(router.push).toHaveBeenCalledWith("/inbox");
    expect(disabled()).toEqual(ALL);
  });

  it.each([
    ["已经确认", lead("processing", confirmed)],
    ["换成新的一份草稿", lead("processing", { draft: draft("d-2") })],
  ])("途中轮询先读到%s、核对页换掉：那次请求结束才放开", async (_name, after) => {
    tap("确认客户资料");
    const old = h1();
    current = after;
    await pass(4_100);
    expect(old.isConnected).toBe(false);
    expect(disabled()).toEqual(ALL);
    await answer.fail(new ApiError("不能确认。", 403, undefined, "FORBIDDEN"));
    expect(disabled()).toEqual(NONE);
  });

  it("途中核对页换掉，那次确认成功了：照样跳转，不放开", async () => {
    tap("确认客户资料");
    current = lead("processing", confirmed);
    await pass(4_100);
    await answer.ok();
    expect(router.push).toHaveBeenCalledWith("/inbox");
    expect(disabled()).toEqual(ALL);
  });

  it("换成新的一份以后又确认一次：先结束的那次不会提前放开", async () => {
    tap("确认客户资料");
    const first = answer;
    current = lead("processing", { draft: draft("d-2") });
    await pass(4_100);
    tap("确认客户资料");
    expect(confirms()).toBe(2);
    await first.fail(new ApiError("不能确认。", 403, undefined, "FORBIDDEN"));
    expect(disabled()).toEqual(ALL);
    await answer.fail(new ApiError("不能确认。", 403, undefined, "FORBIDDEN"));
    expect(disabled()).toEqual(NONE);
  });

  describe.each(["确认", "重新核对"])("等“%s”的结果时用户已经离开", (how) => {
    /** 点下去，返回“服务器说成功了”。 */
    async function start(): Promise<() => Promise<void>> {
      if (how === "确认") {
        tap("确认客户资料");
        return () => answer.ok();
      }
      receipts = () => Promise.reject(TIMEOUT());
      tap("确认客户资料");
      await answer.fail(TIMEOUT());
      await pass(0);
      let found!: (value: unknown) => void;
      receipts = () => new Promise((resolve) => (found = resolve));
      tap("重新核对");
      const [, init] = api.mock.calls.findLast(([path]) => path === "/sync/receipts")!;
      const { client_ids } = JSON.parse(init!.body as string);
      return () => act(async () => found({ accepted: client_ids }));
    }
    const moved = () => [...router.push.mock.calls, ...router.replace.mock.calls];

    beforeEach(() => {
      router.replace.mockReset();
      window.history.replaceState(null, "", "/");
    });
    afterEach(() => window.history.replaceState(null, "", "/"));

    it("页面已经换掉：不跳转；那一页上的“没录到”还在，不出“已确认”，数字马上更新", async () => {
      const heard = vi.fn();
      const stop = onCountsChanged(heard);
      const succeed = await start();
      cleanup();
      render(<FlashNotice />);
      act(() => showFlashNotice({ key: "not-recorded", text: EMPTY, sticky: true }));
      await succeed();
      await pass(1_000);
      stop();
      expect(moved()).toEqual([]);
      expect(screen.getByText(EMPTY)).toBeTruthy();
      expect(screen.queryByText(/已确认/)).toBeNull();
      expect(takeFlashNotice()).toBeNull();
      expect(heard.mock.calls).toEqual([["now"]]);
    });

    it("后退了、地址已经变了但页面还没卸载：不跳转", async () => {
      const succeed = await start();
      window.history.replaceState(null, "", "/record");
      await succeed();
      await pass(1_000);
      expect(moved()).toEqual([]);
      expect(disabled()).toEqual(NONE); // 没有跳转就要放开
    });

    it("离开又回到这位客户，正在打字：不跳转，字还在", async () => {
      const succeed = await start();
      cleanup();
      render(<LeadDetail leadId="lead-1" />);
      await pass(50);
      expect(disabled()).toEqual(NONE);
      await startTyping();
      await succeed();
      await pass(1_000);
      expect(moved()).toEqual([]);
      expect(box().value).toBe(TEXT);
    });
  });

  it("拍名片的面板开着时服务器关掉了名片识别：之后照样能确认", async () => {
    tap("拍名片");
    await idle();
    const me = shell.me;
    shell.me = { ...me, data_flow: { ...dataFlow, card: null } } as never;
    try {
      await pass(4_100); // 下一次轮询重新渲染
      expect(screen.queryByTestId("card-camera")).toBeNull();
      tap("确认客户资料");
      expect(confirms()).toBe(1);
      await answer.fail(new ApiError("不能确认。", 403, undefined, "FORBIDDEN"));
    } finally {
      shell.me = me;
    }
    await pass(4_100); // 又能用了：面板不会自己弹出来
    expect(screen.getByRole("button", { name: "拍名片" })).toBeTruthy();
    expect(document.querySelector("dialog[open]")).toBeNull();
  });

  /** 两次点按落在同一次重新渲染之前：第二次点的时候按钮还没禁用。 */
  const together = (...names: string[]) => {
    const buttons = names.map((name) => screen.getByRole("button", { name }));
    return act(async () => buttons.forEach((button) => button.click()));
  };
  const opened = () =>
    screen.queryByLabelText("记录内容") ?? document.querySelector("dialog[open]");

  describe.each(ENTRIES)("同一瞬间点“%s”和确认", (name) => {
    it("先点它：不发确认请求；关掉以后能确认", async () => {
      await together(name, "确认客户资料");
      await idle();
      expect(confirms()).toBe(0);
      expect(opened()).not.toBeNull();
      if (name === "打字") tap("关闭");
      else if (name === "录音") tap("先不录");
      else fireEvent(screen.getByTestId("card-camera"), new Event("cancel"));
      await pass(0);
      expect(opened()).toBeNull();
      tap("确认客户资料");
      expect(confirms()).toBe(1);
    });

    it("先点确认：打不开", async () => {
      await together("确认客户资料", name);
      await idle();
      expect(confirms()).toBe(1);
      expect(opened()).toBeNull();
    });

    it("先点“重新核对”：打不开", async () => {
      receipts = () => Promise.reject(TIMEOUT());
      tap("确认客户资料");
      await answer.fail(TIMEOUT());
      await pass(0);
      const queries = () => api.mock.calls.filter(([path]) => path === "/sync/receipts").length;
      receipts = () => new Promise(() => undefined);
      await together("重新核对", name);
      await idle();
      expect(queries()).toBe(2);
      expect(opened()).toBeNull();
    });

    it("先点它再点“重新核对”：不查", async () => {
      receipts = () => Promise.reject(TIMEOUT());
      tap("确认客户资料");
      await answer.fail(TIMEOUT());
      await pass(0);
      const before = api.mock.calls.filter(([path]) => path === "/sync/receipts").length;
      await together(name, "重新核对");
      await idle();
      expect(api.mock.calls.filter(([path]) => path === "/sync/receipts").length).toBe(before);
      expect(opened()).not.toBeNull();
    });
  });
});

/**
 * 客户页上其他“请求成功后自动离开”的地方（架构师，PR #99）：等的时候用户已经走了，就不跳转。
 * 每一种都先证明还在这一页时会跳转，不然“没有跳转”说明不了什么。
 */
describe("等结果时用户已经离开：不跳转", () => {
  const PROMPT = {
    id: "p-1",
    kind: "record",
    mentions: [],
    customer_count: 2,
    record_count: 1,
    copy_count: 2,
    can_decide: true,
    can_split: true,
    deletes_customer: false,
    other_recorder_names: [],
    decider_name: null,
  };
  const SUMMARY = {
    record_count: 1,
    others_record_count: 0,
    other_recorder_count: 0,
    other_recorders: [],
  };
  let reply: { ok: (value: unknown) => void; fail: (error: Error) => void } | null;
  let hold: (path: string, method: string) => boolean;
  const moved = () => [...router.push.mock.calls, ...router.replace.mock.calls].flat();
  const openSplit = () => {
    tap("拆成 2 条，我来分文字");
    const sheet = document.querySelector<HTMLElement>("dialog[open]")!;
    fireEvent.click(within(sheet).getByRole("button", { name: "拆成 2 条" }));
  };

  type Exit = {
    name: string;
    to: string;
    notice: string | null;
    start: () => Promise<void>;
    finish: () => void;
  };
  const EXITS: Exit[] = [
    {
      name: "拆分成功",
      to: "/inbox",
      notice: "已拆成 2 条",
      start: async () => {
        hold = (path) => path.endsWith("/split");
        openSplit();
      },
      finish: () => reply!.ok({ copies: [{ id: "a" }, { id: "b" }], lead_deleted: false }),
    },
    {
      name: "别人拆分了，客户跟着删除",
      to: "/leads",
      notice: "",
      start: async () => {
        hold = (path) => path.endsWith("/split");
        openSplit();
        await act(async () =>
          reply!.fail(
            new ApiError("已经处理过。", 409, undefined, "SPLIT_PROMPT_DECIDED", {
              decision: "split",
            }),
          ),
        );
        hold = (path) => path === "/leads/lead-1";
        tap("看最新的资料");
      },
      finish: () => reply!.fail(new ApiError("客户不存在。", 404)),
    },
    {
      name: "存草稿再离开",
      to: "/leads",
      notice: null,
      start: async () => {
        hold = (_path, method) => method === "PATCH";
        fireEvent.change(screen.getByLabelText("联系人"), { target: { value: "Marco B" } });
        await pass(0);
        fireEvent.click(screen.getByRole("link", { name: "返回客户列表" }));
        tap("存草稿再离开");
      },
      finish: () => reply!.ok({ ...draft("d-1"), revision: 2 }),
    },
    {
      name: "删除客户",
      to: "/leads",
      notice: "已删除 Marco",
      start: async () => {
        hold = (path, method) => path === "/leads/lead-1" && method === "DELETE";
        tap("删除这位客户");
        await pass(0);
        const sheet = document.querySelector<HTMLElement>("dialog[open]")!;
        fireEvent.click(within(sheet).getAllByRole("button", { name: /^删除/ })[0]);
      },
      finish: () => reply!.ok(null),
    },
  ];

  beforeEach(async () => {
    reply = null;
    hold = () => false;
    clearDeletedLeads();
    router.push.mockReset();
    router.replace.mockReset();
    api.mockReset().mockImplementation((path, init) => {
      if (hold(path, init?.method ?? "GET"))
        return new Promise((ok, fail) => {
          reply = { ok, fail };
        });
      if (path.endsWith("/delete-summary")) return Promise.resolve(SUMMARY);
      return Promise.resolve(lead("idle", { draft: { ...draft("d-1"), split_prompt: PROMPT } }));
    });
    window.history.replaceState(null, "", "/");
    render(<LeadDetail leadId="lead-1" />);
    await pass(50);
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  describe.each(EXITS)("$name", ({ name, to, notice, start, finish }) => {
    it("对照：还在这一页，照常跳转", async () => {
      await start();
      expect(reply).not.toBeNull();
      await act(async () => finish());
      await pass(1_000);
      expect(moved()).toEqual([to]);
      const text = takeFlashNotice()?.text;
      if (notice === null) expect(text).toBeUndefined();
      else expect(text).toContain(notice);
    });

    it("页面已经换掉：只有拆分成功照样出提示", async () => {
      await start();
      cleanup();
      const heard = vi.fn();
      const stop = onCountsChanged(heard);
      await act(async () => finish());
      await pass(1_000);
      stop();
      if (name === "删除客户") {
        // 提示不出，但首页数字马上更新，列表里也去掉这一位。
        expect(heard.mock.calls).toEqual([["now"]]);
        expect(deletedLeads().has("lead-1")).toBe(true);
      }
      expect(moved()).toEqual([]);
      if (name === "拆分成功") expect(takeFlashNotice()?.text).toContain(notice);
      else expect(takeFlashNotice()).toBeNull();
    });

    it("地址已经变了", async () => {
      await start();
      window.history.replaceState(null, "", "/record");
      await act(async () => finish());
      await pass(1_000);
      expect(moved()).toEqual([]);
    });
  });
});

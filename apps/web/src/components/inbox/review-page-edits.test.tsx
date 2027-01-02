import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";

/*
 * 核对文字页：改过的文字在任何情况下都不能悄悄丢掉。
 * 1. 回到前台重新读取失败，或读到这条已经不在列表里：表单留着；
 * 2. 没能确认有没有提交成功：文字和归属只读，直到查出结果（所以没有“后来改的、没交上去的”内容）。
 * 网络只在 apiRequest 这一层替换；“回到前台”用外壳换了一个新的 current 对象来表示（真实外壳就是这样触发的）。
 */
const push = vi.fn();
const replace = vi.fn();
const router = { push, replace };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
let shell: { status: string; current: { id: string } | null; me: { user_id: string } };
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
const api = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string, init?: RequestInit) => api(path, init),
}));
const { ReviewPage } = await import("./review-page");

const ORIGINAL = "卡萨布里萨，联系人马可";
const EDITED = "Casa Brisa，联系人 Marco";
const LATER = "Casa Brisa，联系人 Marco，要竹制砧板";
const offline = () => new ApiError("无法连接", 0, "NETWORK_ERROR");
const unavailable = () => new ApiError("x", 503);

/** `{ body }`：200，但内容是这个。 */
type Read = "ok" | "gone" | Error | { body: unknown };
type Sent = { request_id: string; target: string; records: { content: string }[] };

/** 按顺序回答读取、提交、查回执；读取用完后一直是最后一种。 */
function answer(plan: {
  reads?: Read[];
  submits?: (Error | object)[];
  receipts?: ("done" | "not_done" | Error)[];
}) {
  const { reads = ["ok"], submits = [], receipts = [] } = plan;
  const sent: Sent[] = [];
  api.mockImplementation(async (path, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (path === "/me/pending/review") {
      sent.push(body);
      const next = submits.shift();
      if (next instanceof Error) throw next;
      return next;
    }
    if (path === "/sync/receipts") {
      const next = receipts.shift();
      if (next instanceof Error) throw next;
      return { accepted: next === "done" ? body.client_ids : [] };
    }
    const read = reads.length > 1 ? reads.shift() : reads[0];
    if (read instanceof Error) throw read;
    if (typeof read === "object") return read.body;
    const record = {
      id: "record-1",
      content: ORIGINAL,
      original_content: ORIGINAL,
      capture_kind: "voice",
      captured_at: "2026-03-12T08:58:00Z",
      created_by: "user-1",
      created_by_name: "王小雨",
      is_mine: true,
      resolution: "needs_selection",
    };
    return { review: read === "gone" ? [] : [record], exhibition_timezone: "Europe/Berlin" };
  });
  return sent;
}

async function openPage() {
  const user = userEvent.setup();
  const page = <ReviewPage messageId="record-1" fromNotes={false} />;
  const view = render(page);
  await screen.findByLabelText("记录文字");
  /** 回到前台，等第 `count` 次读取的结果画到页面上。 */
  const foreground = async (count: number) => {
    shell = { ...shell, current: { id: "fair-1" } };
    view.rerender(<ReviewPage messageId="record-1" fromNotes={false} />);
    await vi.waitFor(() => expect(readCount()).toBe(count));
    await act(async () => {});
  };
  return { user, foreground };
}

const box = () => screen.getByLabelText<HTMLTextAreaElement>("记录文字");
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const readCount = () => api.mock.calls.filter(([path]) => path.startsWith("/me/pending?")).length;

async function edit(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.clear(box());
  await user.type(box(), text);
}

beforeEach(() => {
  vi.clearAllMocks();
  shell = { status: "ready", current: { id: "fair-1" }, me: { user_id: "user-1" } };
});
afterEach(cleanup);

const choice = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const NOTE = "只是展会笔记，不是客户";
/** 文字框只读但没有禁用（能选中、复制），归属不能操作。 */
function expectLocked(text: string) {
  expect(box().value).toBe(text);
  expect(box().readOnly).toBe(true);
  expect(box().disabled).toBe(false);
  expect(box().closest("[inert]")).toBeNull();
  expect(choice(NOTE).closest("[inert]")).not.toBeNull();
}
function expectEditable(text: string) {
  expect(box().value).toBe(text);
  expect(box().readOnly).toBe(false);
  expect(choice(NOTE).closest("[inert]")).toBeNull();
}

describe("回到前台重新读取", () => {
  it("失败两次：画面不变；之后读取成功，照常提交改过的文字", async () => {
    const sent = answer({
      reads: ["ok", offline(), unavailable(), "ok"],
      submits: [{ records: [] }],
    });
    const { user, foreground } = await openPage();
    await edit(user, EDITED);
    for (const count of [2, 3, 4]) {
      await foreground(count);
      expectEditable(EDITED);
      expect(screen.getByText("1 / 1")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByText("读取不到这条记录")).toBeNull();
    }
    await user.click(button("文字没问题，开始整理"));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(sent.map((body) => body.records[0].content)).toEqual([EDITED]);
  });

  it("失败后直接提交，记录已被别人处理：服务器拒绝，文字和归属都还在", async () => {
    const sent = answer({
      reads: ["ok", offline()],
      submits: [new ApiError("这条记录已分配，请重新加载核对。", 409)],
    });
    const { user, foreground } = await openPage();
    await edit(user, EDITED);
    await user.click(choice(NOTE));
    await foreground(2);
    await user.click(button("文字没问题，开始整理"));
    expect(await screen.findByText("这条记录已分配，请重新加载核对。")).toBeTruthy();
    expect(sent).toHaveLength(1);
    expectEditable(EDITED);
    expect(choice(NOTE).checked).toBe(true);
    expect(replace).not.toHaveBeenCalled();
  });

  it("第一次打开就读不到：仍是整页出错和“重新读取”", async () => {
    answer({ reads: [offline(), "ok"] });
    render(<ReviewPage messageId="record-1" fromNotes={false} />);
    expect(await screen.findByText("读取不到这条记录")).toBeTruthy();
    await userEvent.click(button("重新读取"));
    expect(await screen.findByLabelText("记录文字")).toBeTruthy();
  });

  it("已经不在列表里、文字改过：只读留着，再读取失败也不清掉，只能回到待处理", async () => {
    answer({ reads: ["ok", "gone", offline(), "gone"] });
    const { user, foreground } = await openPage();
    await edit(user, EDITED);
    for (const count of [2, 3, 4]) {
      await foreground(count);
      expect(await screen.findByText("这条记录已经处理过了")).toBeTruthy();
      expectLocked(EDITED);
    }
    expect(
      screen.getByText("它可能已经分配给客户，或者被删除。改过的文字还在这一页，可以先复制。"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "稍后" })).toBeNull();
    await user.click(button("回到待处理"));
    expect(replace).toHaveBeenCalledWith("/inbox");
  });

  // 200 但列表读不懂：和读取失败一样，不能当成“列表里没有这一条”。
  const MALFORMED: [string, unknown][] = [
    ["不是 JSON", null],
    ["没有列表", {}],
    ["列表是 null", { review: null }],
    ["列表是对象", { review: {} }],
    ["列表里有 null", { review: [null] }],
    ["记录没有编号", { review: [{ content: "x" }] }],
    ["记录没有文字", { review: [{ id: "record-1" }] }],
  ];
  it.each(MALFORMED)("读取成功但%s：文字和归属都留着，不说已经处理过了", async (_name, body) => {
    const sent = answer({ reads: ["ok", { body }, "ok"], submits: [{ records: [] }] });
    const { user, foreground } = await openPage();
    await edit(user, EDITED);
    await user.click(choice(NOTE));
    for (const count of [2, 3]) {
      await foreground(count);
      expect(screen.queryByText("这条记录已经处理过了")).toBeNull();
      expectEditable(EDITED);
      expect(choice(NOTE).checked).toBe(true);
    }
    await user.click(button("文字没问题，开始整理"));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(sent.map((item) => [item.target, item.records[0].content])).toEqual([["note", EDITED]]);
  });

  it.each(MALFORMED)("读取成功但%s、只改了归属：归属也留着", async (_name, body) => {
    answer({ reads: ["ok", { body }] });
    const { user, foreground } = await openPage();
    await user.click(choice(NOTE));
    await foreground(2);
    expect(screen.queryByText("这条记录已经处理过了")).toBeNull();
    expectEditable(ORIGINAL);
    expect(choice(NOTE).checked).toBe(true);
  });

  it.each(MALFORMED)("第一次打开，读取成功但%s：整页出错，可以重新读取", async (_name, body) => {
    answer({ reads: [{ body }, "ok"] });
    render(<ReviewPage messageId="record-1" fromNotes={false} />);
    expect(await screen.findByText("读取不到这条记录")).toBeTruthy();
    expect(screen.queryByText("这条记录已经处理过了")).toBeNull();
    await userEvent.click(button("重新读取"));
    expect(await screen.findByLabelText("记录文字")).toBeTruthy();
  });

  it("从展会笔记打开，读取成功但列表读不懂：同样留着", async () => {
    const good = {
      id: "record-1",
      content: ORIGINAL,
      original_content: ORIGINAL,
      capture_kind: "voice",
      captured_at: "2026-03-12T08:58:00Z",
    };
    let items: unknown = [good];
    api.mockImplementation(async () => ({ items, exhibition_timezone: "Europe/Berlin" }));
    const user = userEvent.setup();
    const view = render(<ReviewPage messageId="record-1" fromNotes />);
    await screen.findByLabelText("记录文字");
    await edit(user, EDITED);
    items = undefined;
    shell = { ...shell, current: { id: "fair-1" } };
    view.rerender(<ReviewPage messageId="record-1" fromNotes />);
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByText("这条记录已经处理过了")).toBeNull();
    expectEditable(EDITED);
  });

  it("已经不在列表里、只改了归属：仍是整页“已经处理过了”", async () => {
    answer({ reads: ["ok", "gone"] });
    const { user, foreground } = await openPage();
    await user.click(choice(NOTE));
    await foreground(2);
    expect(await screen.findByText("这条记录已经处理过了")).toBeTruthy();
    expect(screen.queryByLabelText("记录文字")).toBeNull();
  });
});

it("提交被拒绝、回答读不懂（例如 403 加一个网页）：不叫用户刷新，文字留着", async () => {
  answer({ submits: [new ApiError("出了点问题，请刷新页面再试。", 403)] });
  const { user } = await openPage();
  await edit(user, EDITED);
  await user.click(button("文字没问题，开始整理"));
  expect(await screen.findByText("没有提交")).toBeTruthy();
  expect(screen.getByText("服务暂时不可用，请稍后再试。")).toBeTruthy();
  expect(document.body.textContent).not.toContain("刷新");
  expectEditable(EDITED);
});

describe("没能确认是否提交成功", () => {
  const receiptCount = () => api.mock.calls.filter(([path]) => path === "/sync/receipts").length;
  async function submitUnknown() {
    const { user, foreground } = await openPage();
    await edit(user, EDITED);
    await user.click(choice(NOTE));
    await user.click(button("文字没问题，开始整理"));
    await screen.findByText("没能确认是否提交成功", { selector: ":not(h2)" });
    return { user, foreground };
  }

  it("改不了文字和归属；又没能确认仍然只读；查到已提交按成功离开", async () => {
    const sent = answer({ submits: [unavailable()], receipts: [offline(), offline(), "done"] });
    const { user } = await submitUnknown();
    await user.type(box(), "后来改的");
    expectLocked(EDITED);
    await user.click(button("重新确认"));
    await vi.waitFor(() => expect(receiptCount()).toBe(2));
    await user.click(await screen.findByRole("button", { name: "重新确认" }));
    expectLocked(EDITED);
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(sent).toHaveLength(1);
  });

  it("查到没处理：马上可以改，还是刚才那一版；改过再提交用新的编号", async () => {
    const sent = answer({
      submits: [unavailable(), { records: [] }],
      receipts: [offline(), "not_done"],
    });
    const { user } = await submitUnknown();
    await user.click(button("重新确认"));
    await screen.findByRole("button", { name: "再提交一次" });
    expectEditable(EDITED);
    expect(choice(NOTE).checked).toBe(true);
    await edit(user, LATER);
    await user.click(button("再提交一次"));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(sent.map((body) => body.records[0].content)).toEqual([EDITED, LATER]);
    expect(sent[1].request_id).not.toBe(sent[0].request_id);
  });

  it("查到没处理、没有再改：再提交用同一个编号", async () => {
    const sent = answer({
      submits: [unavailable(), { records: [] }],
      receipts: [offline(), "not_done"],
    });
    const { user } = await submitUnknown();
    await user.click(button("重新确认"));
    await user.click(await screen.findByRole("button", { name: "再提交一次" }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(sent[1].request_id).toBe(sent[0].request_id);
  });

  it("这时回到前台读到它不在列表里：不切换画面，由“重新确认”给结果", async () => {
    answer({ reads: ["ok", "gone"], submits: [unavailable()], receipts: [offline(), "done"] });
    const { user, foreground } = await submitUnknown();
    await foreground(2);
    expect(screen.queryByText("这条记录已经处理过了")).toBeNull();
    expectLocked(EDITED);
    await user.click(button("重新确认"));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
  });

  it.each(["正在提交…", "正在确认…"])("%s 时回到前台也不切换画面", async (label) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    answer({ reads: ["ok", "gone"], submits: [unavailable(), {}], receipts: [offline(), "done"] });
    const plain = api.getMockImplementation()!;
    const { user, foreground } = label === "正在确认…" ? await submitUnknown() : await openPage();
    if (label === "正在提交…") await edit(user, EDITED);
    api.mockImplementation(async (path, init) => {
      if (!path.startsWith("/me/pending?")) await held;
      return plain(path, init);
    });
    await user.click(button(label === "正在提交…" ? "文字没问题，开始整理" : "重新确认"));
    await foreground(2);
    expect(screen.getByRole("button", { name: label })).toBeTruthy();
    expect(screen.queryByText("这条记录已经处理过了")).toBeNull();
    expectLocked(EDITED);
    await act(async () => release());
  });
});

/** 刷新时浏览器会不会提示：发一个可取消的 beforeunload，看有没有被拦下。 */
const reloadPrompts = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

it("提交成功后、下一页还没打开时刷新：不提示；用 replace 盖掉守卫条目，只跳一次", async () => {
  answer({ submits: [{ records: [] }] });
  const { user } = await openPage();
  expect(reloadPrompts()).toBe(false);
  await edit(user, EDITED);
  expect(reloadPrompts()).toBe(true);
  await user.click(button("文字没问题，开始整理"));
  await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
  expect(reloadPrompts()).toBe(false);
  expect(replace).toHaveBeenCalledTimes(1);
  expect(push).not.toHaveBeenCalled();
});

it("离开面板开着时读到这条已经被处理：面板关掉，文字只读留着，刷新仍提示", async () => {
  // jsdom 的 <dialog> 没有 close()。
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  answer({ reads: ["ok", "gone"] });
  const { user, foreground } = await openPage();
  await edit(user, EDITED);
  await user.click(button("稍后"));
  const panel = screen.getByText("改过的文字还没提交").closest("dialog")!;
  expect(panel.hasAttribute("open")).toBe(true);
  await foreground(2);
  expect(panel.hasAttribute("open")).toBe(false);
  expect(screen.getByText("这条记录已经处理过了")).toBeTruthy();
  expectLocked(EDITED);
  expect(reloadPrompts()).toBe(true);
});

describe("一起记的录音和名片（EA-09）", () => {
  const VOICE = { id: "record-1", content: ORIGINAL, capture_kind: "voice" };
  const CARD = { id: "record-2", content: "Lena Vogt", capture_kind: "card" };
  const list = (...records: object[]): Read => ({
    body: {
      review: records.map((record) => ({
        original_content: "",
        capture_group_id: "group-1",
        captured_at: "2026-03-12T08:58:00Z",
        is_mine: true,
        resolution: "needs_selection",
        ...record,
      })),
      exhibition_timezone: "Europe/Berlin",
    },
  });
  const open = async () => {
    const user = userEvent.setup();
    const page = () => <ReviewPage messageId="record-1" fromNotes={false} />;
    const view = render(page());
    await screen.findByRole("heading", { name: "核对文字" });
    const foreground = async (count: number) => {
      shell = { ...shell, current: { id: "fair-1" } };
      view.rerender(page());
      await vi.waitFor(() => expect(readCount()).toBe(count));
      await act(async () => {});
    };
    return { user, foreground };
  };
  const field = (name: string) => screen.queryByLabelText<HTMLTextAreaElement>(name);
  const card = () => field("名片上识别出的文字");

  it("只改名片那一条也算改过：刷新提示；改回原值就不提示", async () => {
    answer({ reads: [list(VOICE, CARD)] });
    const { user } = await open();
    expect(reloadPrompts()).toBe(false);
    await user.type(card()!, "!");
    expect(reloadPrompts()).toBe(true);
    await user.type(card()!, "{Backspace}");
    expect(reloadPrompts()).toBe(false);
  });

  it("改录音文字时名片刚到：改过的还在，只提交打开时的那一条", async () => {
    const sent = answer({ reads: [list(VOICE), list(VOICE, CARD)], submits: [{ records: [] }] });
    const { user, foreground } = await open();
    await user.type(field("记录文字")!, "!");
    await foreground(2);
    expect(field("记录文字")!.value).toBe(`${ORIGINAL}!`);
    expect(card()).toBeNull();
    await user.click(button("文字没问题，开始整理"));
    expect(sent[0].records).toHaveLength(1);
    expect(sent[0].records[0].content).toBe(`${ORIGINAL}!`);
    // 名片和这一条是一组，不是下一条。
    expect(replace).toHaveBeenCalledWith("/inbox");
  });

  it("没改过时名片刚到：换成两条的一组", async () => {
    answer({ reads: [list(VOICE), list(VOICE, CARD)] });
    const { foreground } = await open();
    await foreground(2);
    expect(field("录音转写的文字")!.value).toBe(ORIGINAL);
    expect(card()!.value).toBe("Lena Vogt");
  });

  it("改过这一项后换到下一项：显示下一项，不留着上一项的表单", async () => {
    const other = { ...CARD, id: "record-3", content: "下一项", capture_group_id: "group-2" };
    answer({ reads: [list(VOICE, other)] });
    const user = userEvent.setup();
    const view = render(<ReviewPage messageId="record-1" fromNotes={false} />);
    await user.type(await screen.findByLabelText("记录文字"), "!");
    view.rerender(<ReviewPage messageId="record-3" fromNotes={false} />);
    await vi.waitFor(() => expect(card()?.value).toBe("下一项"));
    expect(field("记录文字")).toBeNull();
    expect(reloadPrompts()).toBe(false);
  });

  it("改过名片文字，其中一条已经被处理：两条都只读留着，不能提交", async () => {
    answer({ reads: [list(VOICE, CARD), list(VOICE)] });
    const { user, foreground } = await open();
    await user.type(card()!, "!");
    await foreground(2);
    expect(screen.getByText("这条记录已经处理过了")).toBeTruthy();
    expect(card()!.value).toBe("Lena Vogt!");
    expect(card()!.readOnly && field("录音转写的文字")!.readOnly).toBe(true);
    expect(screen.queryByRole("button", { name: "文字没问题，开始整理" })).toBeNull();
    expect(reloadPrompts()).toBe(true);
  });
});

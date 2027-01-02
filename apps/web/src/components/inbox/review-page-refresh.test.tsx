import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PendingRecord } from "@/lib/pending-api";

/*
 * 核对文字改过字，先前点的切换展会失败，点红条上的“刷新”（QA 发现，EA-DEVICE-08）：外壳回到读取中，表单
 * 不能跟着卸载。都从 `ReviewScreen` 渲染：出错的是它和 `ShellGate` 的位置关系，只渲染 `ReviewPage` 测不出来。
 * 外壳用替身，按 `shell-provider.tsx` 的顺序改状态；网络只在 apiRequest 这一层替换。
 */
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/inbox/review/record-1",
  useSearchParams: () => new URLSearchParams(),
}));
type Shell = { status: string; error: string; current: { id: string } | null };
const ready = (id: string | null = "fair-a"): Shell => ({
  status: "ready",
  error: "",
  current: id ? { id } : null,
});
const reload = vi.fn();
const shell = { ...ready(), exhibitions: [], me: { user_id: "user-1" }, refused: false, reload };
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
const api = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string, init?: RequestInit) => api(path, init),
}));
const { ReviewScreen } = await import("./review-page");

const EDITED = "改过的字";
const READING = "正在读取…";
const SHELL_FAILED = "没有读取到你的展会";
const SUBMIT = "文字没问题，开始整理";
const record = (id: string, group: string | null = null) =>
  ({
    id,
    content: `原文 ${id}`,
    original_content: `原文 ${id}`,
    capture_kind: "voice",
    capture_group_id: group,
    captured_at: "2026-03-12T08:58:00Z",
    created_by: "user-1",
    created_by_name: "王小雨",
    is_mine: true,
    resolution: "needs_selection",
  }) as unknown as PendingRecord;
let lists: Record<string, PendingRecord[]>;
const submitted: unknown[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  // jsdom 没有实现原生 <dialog> 的打开和关闭。
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  // 上一个用例改过文字：守卫留下的历史状态不能带过来。
  window.history.replaceState(null, "", "/inbox/review/record-1");
  Object.assign(shell, ready());
  lists = { "fair-a": [record("record-1")], "fair-b": [record("other")] };
  submitted.length = 0;
  api.mockImplementation(async (path, init) => {
    if (path === "/me/pending/review") {
      submitted.push(JSON.parse(String(init?.body)));
      return { records: [] };
    }
    const id = /fair-[ab]/.exec(path)![0];
    return { review: lists[id], items: lists[id], exhibition_timezone: "Europe/Berlin" };
  });
});
afterEach(cleanup);

const box = () => screen.getByLabelText<HTMLTextAreaElement>("记录文字");
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });
const noteChoice = () => document.getElementById("choice-note") as HTMLInputElement;
const reads = () =>
  api.mock.calls.flatMap(([path]) => (/pending\?/.test(path) ? /fair-[ab]/.exec(path)! : []));

function show() {
  const page = () => <ReviewScreen messageId="record-1" fromNotes={false} />;
  const view = render(page());
  /** 外壳换成这个状态，等读取的结果画出来。 */
  return async (patch: Partial<Shell>) => {
    Object.assign(shell, patch);
    view.rerender(page());
    await act(async () => undefined);
  };
}

/** 打开，改字（不给 `text` 就不改），切换展会失败，红条出来。 */
async function openFailed(text: string | null = EDITED) {
  const set = show();
  await screen.findByLabelText("记录文字");
  if (text) fireEvent.change(box(), { target: { value: text } });
  await set({ error: "服务暂时不可用" });
  const startRefresh = async () => {
    fireEvent.click(button("刷新"));
    expect(reload).toHaveBeenCalledTimes(1);
    await set({ status: "loading", error: "" });
    expect(screen.getAllByText(READING)).toHaveLength(1);
  };
  return { set, startRefresh };
}

it("对照：只出红条，不点刷新：改过的字还在", async () => {
  await openFailed();
  expect(box().value).toBe(EDITED);
});

it("点了刷新：读取中和读完以后，改过的字都在，还能改", async () => {
  const { set, startRefresh } = await openFailed();
  await startRefresh();
  expect(box().value).toBe(EDITED);
  await set(ready());
  expect(screen.queryByText(READING)).toBeNull();
  expect(box().value).toBe(EDITED);
  expect(box().readOnly).toBe(false);
});

it("刷新前后是同一个输入框，选好的归属也还在", async () => {
  const { set, startRefresh } = await openFailed();
  const before = box();
  fireEvent.click(noteChoice());
  await startRefresh();
  await set(ready());
  expect(box()).toBe(before);
  expect(noteChoice().checked).toBe(true);
});

it("刷新失败，再点重新读取：错误显示出来，改过的字一直在", async () => {
  const { set, startRefresh } = await openFailed();
  await startRefresh();
  await set({ status: "error", error: "请检查网络后重试。" });
  expect(screen.getByText(SHELL_FAILED)).toBeTruthy();
  expect(box().value).toBe(EDITED);
  fireEvent.click(button("重新读取"));
  expect(reload).toHaveBeenCalledTimes(2);
  await set({ status: "loading", error: "" });
  await set(ready());
  expect(screen.queryByText(SHELL_FAILED)).toBeNull();
  expect(box().value).toBe(EDITED);
});

it.each([
  ["换成了别的展会", "fair-b"],
  ["选不出当前展会", null],
])("刷新后%s：清单还按原来的展会读，交的是改过的字", async (_name, id) => {
  const { set, startRefresh } = await openFailed();
  await startRefresh();
  const before = reads().length;
  await set(ready(id));
  expect(reads().slice(before)).toEqual(["fair-a"]);
  expect(box().value).toBe(EDITED);
  fireEvent.click(button(SUBMIT));
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/inbox"));
  expect(submitted).toMatchObject([{ records: [{ message_id: "record-1", content: EDITED }] }]);
});

it("提交还没回来时点刷新：结果回来照常离开，只提交一次", async () => {
  let succeed!: (value: unknown) => void;
  const fallback = api.getMockImplementation()!;
  api.mockImplementation((path, init) =>
    path === "/me/pending/review"
      ? new Promise((resolve) => {
          submitted.push(JSON.parse(String(init?.body)));
          succeed = resolve;
        })
      : fallback(path, init),
  );
  const { set, startRefresh } = await openFailed();
  fireEvent.click(button(SUBMIT));
  await waitFor(() => expect(submitted).toHaveLength(1));
  await startRefresh();
  await set(ready());
  fireEvent.click(button("正在提交…")); // 还在等结果：再点也不会再交一次
  await act(async () => succeed({ records: [] }));
  await waitFor(() => expect(router.replace.mock.calls).toEqual([["/inbox"]]));
  expect(submitted).toHaveLength(1);
});

it("刷新中和刷新后按返回条：有改过的字，仍然先问", async () => {
  const { set, startRefresh } = await openFailed();
  const back = () => fireEvent.click(screen.getByRole("link", { name: /待处理/ }));
  const asked = () => screen.queryByText("改过的文字还没提交");
  await startRefresh();
  // `fireEvent` 返回 false：点击被拦下，没有跳转。
  expect(back()).toBe(false);
  expect(asked()).toBeTruthy();
  fireEvent.click(button("关闭"));
  await set(ready());
  expect(back()).toBe(false);
  expect(asked()).toBeTruthy();
  expect(box().value).toBe(EDITED);
});

it("对照：没改过的表单，刷新后照常换成新的一组", async () => {
  lists["fair-a"] = [record("record-1", "group-1")];
  const { set, startRefresh } = await openFailed(null);
  await startRefresh();
  lists["fair-a"] = [record("record-1", "group-1"), record("record-2", "group-1")];
  await set(ready());
  expect(screen.getByDisplayValue("原文 record-2")).toBeTruthy();
});

it("对照：第一次打开，外壳读取中、读取失败都只显示外壳的那一块；读好以后才有表单", async () => {
  Object.assign(shell, { ...ready(null), status: "loading" });
  const set = show();
  expect(screen.getAllByText(READING)).toHaveLength(1);
  await set({ status: "error", error: "请检查网络后重试。" });
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(screen.getByText(SHELL_FAILED)).toBeTruthy();
  expect(screen.queryByText(READING)).toBeNull();
  expect(reads()).toEqual([]);
  await set(ready());
  expect((await screen.findByLabelText<HTMLTextAreaElement>("记录文字")).value).toBe(
    "原文 record-1",
  );
  expect(screen.queryByText(READING)).toBeNull();
});

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PendingRecord } from "@/lib/pending-api";

/*
 * 核对文字时换了展会（先前点的切换这时才完成，EA-DEVICE-08）：这一条还按它自己的展会读，照常能改、能提交；
 * 真的处理过了才说“已经处理过了”。网络只在 apiRequest 这一层替换。
 */
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const shell = { status: "ready", current: { id: "fair-a" }, me: { user_id: "user-1" } };
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
const api = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string, init?: RequestInit) => api(path, init),
}));
const { ReviewPage } = await import("./review-page");

const PROCESSED = "这条记录已经处理过了";
const EDITED = "改过的文字";
const record = (id: string) =>
  ({
    id,
    content: `原文 ${id}`,
    original_content: `原文 ${id}`,
    capture_kind: "voice",
    capture_group_id: null,
    captured_at: "2026-03-12T08:58:00Z",
    created_by: "user-1",
    created_by_name: "王小雨",
    is_mine: true,
    resolution: "needs_selection",
  }) as unknown as PendingRecord;
/** 每个展会还没处理的记录；待处理和展会笔记用同一份。 */
let lists: Record<string, PendingRecord[]>;
const submitted: { target: string; records: { content: string }[] }[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  // 上一个用例改过文字：守卫留下的历史状态不能带过来。
  window.history.replaceState(null, "", "/inbox/review/record-1");
  shell.current = { id: "fair-a" };
  lists = { "fair-a": [record("record-1"), record("record-2")], "fair-b": [record("other")] };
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
const reads = () =>
  api.mock.calls.flatMap(([path]) =>
    /pending\?|notes$/.test(path) ? /fair-[ab]/.exec(path)! : [],
  );

async function open(fromNotes = false) {
  const page = () => <ReviewPage messageId="record-1" fromNotes={fromNotes} />;
  const view = render(page());
  await screen.findByLabelText("记录文字");
  /** 当前展会变成 `id`（同一个编号就是回到前台），等重新读取的结果画出来。 */
  return async (id: string) => {
    const before = reads().length;
    shell.current = { id };
    view.rerender(page());
    await waitFor(() => expect(reads()).toHaveLength(before + 1));
    await act(async () => undefined);
  };
}

it.each([
  ["待处理", false, "文字没问题，开始整理"],
  ["展会笔记", true, null],
] as const)("从%s打开、改过文字，展会换了：还能改", async (_from, fromNotes, submit) => {
  const change = await open(fromNotes);
  const before = box();
  fireEvent.change(before, { target: { value: EDITED } });
  await change("fair-b");
  expect(reads()).toEqual(["fair-a", "fair-a"]);
  expect(screen.queryByText(PROCESSED)).toBeNull();
  expect(box()).toBe(before);
  expect(before.value).toBe(EDITED);
  expect(before.readOnly).toBe(false);
  if (submit)
    expect(screen.getByRole<HTMLButtonElement>("button", { name: submit }).disabled).toBe(false);
});

it("改过文字，展会换了再提交：交的是这一条改过的文字；回到清单，不去原来展会的下一条", async () => {
  const change = await open();
  fireEvent.change(box(), { target: { value: EDITED } });
  await change("fair-b");
  fireEvent.click(screen.getByRole("button", { name: "文字没问题，开始整理" }));
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/inbox"));
  expect(submitted).toMatchObject([{ records: [{ content: EDITED }] }]);
  expect(JSON.stringify(submitted)).toContain("record-1");
});

it("对照：展会没换，提交后去下一条", async () => {
  await open();
  fireEvent.click(screen.getByRole("button", { name: "文字没问题，开始整理" }));
  await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/inbox/review/record-2"));
});

it("提交还没回来时展会换了：成功后也回到清单", async () => {
  let succeed!: (value: unknown) => void;
  const fallback = api.getMockImplementation()!;
  api.mockImplementation((path, init) =>
    path === "/me/pending/review"
      ? new Promise((resolve) => (succeed = resolve))
      : fallback(path, init),
  );
  const change = await open();
  fireEvent.click(screen.getByRole("button", { name: "文字没问题，开始整理" }));
  await waitFor(() => expect(succeed).toBeTypeOf("function"));
  await change("fair-b");
  await act(async () => succeed({ records: [] }));
  expect(router.replace.mock.calls).toEqual([["/inbox"]]);
});

it("没改文字，展会换了：表单照常，能提交", async () => {
  const change = await open();
  await change("fair-b");
  expect(screen.queryByText(PROCESSED)).toBeNull();
  expect(box().value).toBe("原文 record-1");
  expect(box().readOnly).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "文字没问题，开始整理" }));
  await waitFor(() => expect(submitted).toHaveLength(1));
});

it.each([
  ["展会换了", "fair-b"],
  ["展会没换", "fair-a"],
])("真的处理过了，%s：照样说已经处理过了", async (_name, id) => {
  const change = await open();
  fireEvent.change(box(), { target: { value: EDITED } });
  lists["fair-a"] = [record("record-2")];
  await change(id);
  expect(screen.getByText(PROCESSED)).toBeTruthy();
  expect(box().value).toBe(EDITED);
  expect(box().readOnly).toBe(true);
});

it("真的处理过了、没改文字，展会换了：整页“已经处理过了”", async () => {
  const change = await open();
  lists["fair-a"] = [record("record-2")];
  await change("fair-b");
  expect(screen.getByText(PROCESSED)).toBeTruthy();
  expect(screen.queryByLabelText("记录文字")).toBeNull();
});

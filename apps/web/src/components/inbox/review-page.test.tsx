import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { onCountsChanged } from "@/lib/counts-changed";
import { takeFlashNotice } from "@/lib/flash-notice";

/*
 * 核对文字页：提交 503，按编号查回执又读不懂（例如代理换成了别的页面）。
 * 页面绝不能叫用户刷新——刷新会丢掉改过的文字；要留在这一页用“重新确认”再试。
 * 网络只在 apiRequest 这一层替换，提交、查回执、选文案都走真实代码。
 */
const push = vi.fn();
const replace = vi.fn();
const router = { push, replace };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
const shell = { status: "ready", current: { id: "fair-1" }, me: { user_id: "user-1" } };
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
const api = vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string, init?: RequestInit) => api(path, init),
}));
const { ReviewPage } = await import("./review-page");

const ORIGINAL = "卡萨布里萨，联系人马可";
const EDITED = "Casa Brisa，联系人 Marco";
const UNREADABLE = null; // 200，但正文不是约定的 JSON

/** 依次给每次提交和每次查回执的回答。 */
function answer(submits: (Error | object)[], receipts: ("done" | "not_done" | null)[]) {
  const sent: { request_id: string; records: { content: string }[] }[] = [];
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
      if (next === UNREADABLE) return null;
      return { accepted: next === "done" ? body.client_ids : [] };
    }
    if (path.startsWith("/me/pending"))
      return {
        retry: [],
        review: [
          {
            id: "record-1",
            content: ORIGINAL,
            original_content: ORIGINAL,
            capture_kind: "voice",
            captured_at: "2026-03-12T08:58:00Z",
            created_by: "user-1",
            created_by_name: "王小雨",
            is_mine: true,
            resolution: "needs_selection",
          },
        ],
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: 1,
        exhibition_timezone: "Europe/Berlin",
      };
    throw new Error(`没有替身：${path}`);
  });
  return sent;
}

const unavailable = () => new ApiError("服务暂时不可用，请稍后再试。", 503);

async function editAndSubmit() {
  const user = userEvent.setup();
  render(<ReviewPage messageId="record-1" fromNotes={false} />);
  const box = await screen.findByLabelText("记录文字");
  await user.clear(box);
  await user.type(box, EDITED);
  await user.click(screen.getByRole("button", { name: "文字没问题，开始整理" }));
  return user;
}

/** 停在这一页：说没能确认、有“重新确认”、文字还在，任何地方都不叫用户刷新。 */
async function expectRetryOffered() {
  expect(await screen.findByText("没能确认是否提交成功", { selector: ":not(h2)" })).toBeTruthy();
  expect(screen.getByText("服务暂时不可用，请稍后再试。改过的文字还在这一页。")).toBeTruthy();
  expect(document.body.textContent).not.toContain("刷新");
  expect(screen.getByLabelText<HTMLTextAreaElement>("记录文字").value).toBe(EDITED);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "重新确认" }).disabled).toBe(false);
}

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("首页数字和角标（EA-FIX-01）", () => {
  it("提交成功：通知一次马上重新读取；没提交成功以前不通知", async () => {
    const heard = vi.fn();
    const stop = onCountsChanged(heard);
    answer([unavailable(), { records: [] }], ["not_done"]);
    const user = await editAndSubmit();
    const again = await screen.findByRole("button", { name: "再提交一次" });
    expect(heard).not.toHaveBeenCalled();
    await user.click(again);
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(heard.mock.calls).toEqual([["now"]]);
    stop();
  });
});

describe("提交 503，回执也读不懂", () => {
  it("不叫用户刷新；重新确认查到已处理 → 按提交成功离开", async () => {
    const sent = answer([unavailable()], [UNREADABLE, "done"]);
    const user = await editAndSubmit();
    await expectRetryOffered();
    await user.click(screen.getByRole("button", { name: "重新确认" }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(sent).toHaveLength(1);
  });

  it("重新确认查到没处理 → 再提交一次带着改过的文字和同一个编号", async () => {
    const sent = answer([unavailable(), { records: [] }], [UNREADABLE, "not_done"]);
    const user = await editAndSubmit();
    await expectRetryOffered();
    await user.click(screen.getByRole("button", { name: "重新确认" }));
    await user.click(await screen.findByRole("button", { name: "再提交一次" }));
    await vi.waitFor(() => expect(replace).toHaveBeenCalledWith("/inbox"));
    expect(sent.map((body) => body.records[0].content)).toEqual([EDITED, EDITED]);
    expect(sent[1].request_id).toBe(sent[0].request_id);
  });

  it("重新确认又读不懂 → 文字和“重新确认”都还在", async () => {
    answer([unavailable()], [UNREADABLE, UNREADABLE]);
    const user = await editAndSubmit();
    await expectRetryOffered();
    await user.click(screen.getByRole("button", { name: "重新确认" }));
    await vi.waitFor(() =>
      expect(api.mock.calls.filter(([path]) => path === "/sync/receipts")).toHaveLength(2),
    );
    await expectRetryOffered();
    expect(replace).not.toHaveBeenCalled();
  });
});

/** 没改文字时后退不拦：等结果的时候用户可能已经在别的页面打字，再跳转会把那边关掉（EA-DEVICE-07）。 */
describe("提交还没回来用户就离开了", () => {
  async function submitThen(leave: () => void) {
    let succeed!: (value: unknown) => void;
    answer([], []);
    const fallback = api.getMockImplementation()!;
    api.mockImplementation((path, init) =>
      path === "/me/pending/review"
        ? new Promise((resolve) => (succeed = resolve))
        : fallback(path, init),
    );
    const user = userEvent.setup();
    render(<ReviewPage messageId="record-1" fromNotes={false} />);
    await user.click(await screen.findByRole("button", { name: "文字没问题，开始整理" }));
    await vi.waitFor(() => expect(succeed).toBeTypeOf("function"));
    leave();
    await act(async () => succeed({ records: [] }));
  }
  const moved = () => [...push.mock.calls, ...replace.mock.calls].flat();
  beforeEach(() => void takeFlashNotice());
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("对照：没有离开，照常跳转", async () => {
    await submitThen(() => undefined);
    expect(moved()).toEqual(["/inbox"]);
    expect(takeFlashNotice()?.text).toBe("已开始整理");
  });

  it.each([
    ["页面已经换掉", cleanup],
    ["地址已经变了", () => window.history.replaceState(null, "", "/record")],
  ])("%s：不跳转，不出提示，数字照样更新", async (_name, leave) => {
    const heard = vi.fn();
    const stop = onCountsChanged(heard);
    await submitThen(leave);
    stop();
    expect(moved()).toEqual([]);
    expect(takeFlashNotice()).toBeNull();
    expect(heard.mock.calls).toEqual([["now"]]);
  });
});

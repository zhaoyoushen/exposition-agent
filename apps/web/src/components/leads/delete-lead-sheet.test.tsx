import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onCountsChanged } from "@/lib/counts-changed";

/*
 * EA-20 C17 删除客户的确认面板（Designer 2026-12-23 文案）：打开时读删除提示的数字，只有点主操作才发 DELETE，
 * 结果不明确时重新读取客户（404 = 已删除），“重新确认”只重新读取、不再发删除。
 */

type Call = { path: string; method: string };
const calls: Call[] = [];
let handlers: Record<string, (() => unknown)[]> = {};

class FakeApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

vi.mock("@/lib/api-client", () => ({
  ApiError: FakeApiError,
  apiRequest: vi.fn(async (path: string, init: RequestInit = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    calls.push({ path, method });
    const next = handlers[`${method} ${path}`]?.shift();
    if (!next) throw new Error(`unexpected ${method} ${path}`);
    return next();
  }),
}));

const { DeleteLeadSheet, NOTES_SENTENCE, recordersLine } = await import("./delete-lead-sheet");
const { ApiError } = await import("@/lib/api-client");

const SUMMARY = "/leads/L1/delete-summary";
const ok = (body: unknown) => () => body;
const fail =
  (status: number, message = "x", code?: string) =>
  () => {
    throw new ApiError(message, status, undefined, code);
  };
function on(key: string, ...items: (() => unknown)[]) {
  (handlers[key] ??= []).push(...items);
}
const deletes = () => calls.filter((c) => c.method === "DELETE");
const summary = (record = 5, others = 0, names: string[] = [], people = names.length) => ({
  record_count: record,
  others_record_count: others,
  other_recorder_count: people,
  other_recorders: names,
});

let onDeleted = vi.fn();
let onClose = vi.fn();
function open(name: string | null = "Lena Vogt") {
  return render(
    <DeleteLeadSheet leadId="L1" name={name} open onClose={onClose} onDeleted={onDeleted} />,
  );
}

beforeEach(() => {
  calls.length = 0;
  handlers = {};
  onDeleted = vi.fn();
  onClose = vi.fn();
});
afterEach(cleanup);

describe("recordersLine", () => {
  it("最多 3 个名字，超过写“等 N 人”", () => {
    expect(recordersLine(["王小雨", "李强"], 2)).toBe("录入人：王小雨、李强。");
    expect(recordersLine(["王小雨", "李强", "陈一", "赵四", "钱五"], 5)).toBe(
      "录入人：王小雨、李强、陈一等 5 人。",
    );
  });
});

describe("首页数字和角标（EA-FIX-01）", () => {
  it.each([
    ["删除成功", ok(null), 1],
    ["已经不在了（404）", fail(404), 1],
    ["被拒绝", fail(403), 0],
  ])("%s：通知 %#", async (_name, result, times) => {
    const heard = vi.fn();
    const stop = onCountsChanged(heard);
    on(`GET ${SUMMARY}`, ok(summary(1)));
    on("DELETE /leads/L1", result);
    open();
    await screen.findByText("这位客户的资料和 1 条记录会一起删除，不能恢复。");
    await userEvent.click(screen.getByRole("button", { name: "删除客户" }));
    if (times) await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    else await screen.findByRole("alert");
    expect(heard.mock.calls).toEqual(times ? [["now"]] : []);
    stop();
  });
});

describe("删除客户的确认面板", () => {
  it("打开时先“正在读取…”，主操作不可用；读到后写记录数和随手记那一句，没有别人的记录时是“删除客户”", async () => {
    let release!: (value: unknown) => void;
    on(`GET ${SUMMARY}`, () => new Promise((r) => (release = r)));
    open();
    expect(screen.getByRole("heading", { name: "删除 Lena Vogt？" })).toBeTruthy();
    expect(screen.getByText("正在读取…")).toBeTruthy();
    expect((screen.getByRole("button", { name: "删除客户" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    release(summary(5));
    expect(await screen.findByText("这位客户的资料和 5 条记录会一起删除，不能恢复。")).toBeTruthy();
    expect(screen.getByText(NOTES_SENTENCE)).toBeTruthy();
    expect(screen.queryByText(/别人录的/)).toBeNull();
    expect(deletes()).toHaveLength(0); // 打开面板不删除
  });

  it("有别人录的记录：黄色提醒列出录入人，主操作“仍然删除”；没有名字时标题“删除这位客户？”", async () => {
    on(`GET ${SUMMARY}`, ok(summary(6, 4, ["王小雨", "李强", "陈一", "赵四", "钱五"], 6)));
    open(null);
    expect(screen.getByRole("heading", { name: "删除这位客户？" })).toBeTruthy();
    expect(await screen.findByText("其中 4 条是别人录的")).toBeTruthy();
    expect(screen.getByText("录入人：王小雨、李强、陈一等 6 人。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "仍然删除" })).toBeTruthy();
  });

  it("没有记录：只有一句，没有随手记那一句", async () => {
    on(`GET ${SUMMARY}`, ok(summary(0)));
    open();
    expect(await screen.findByText("这位客户的资料会被删除，不能恢复。")).toBeTruthy();
    expect(screen.queryByText(NOTES_SENTENCE)).toBeNull();
  });

  it("读取失败：写原因和“重新读取”，这时不能删除；重新读取成功后可以删除", async () => {
    on(`GET ${SUMMARY}`, fail(0, "网络不通"), ok(summary(2)));
    on("DELETE /leads/L1", ok(null));
    open();
    expect(await screen.findByText("读取不到这位客户的记录情况。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "删除客户" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await screen.findByText("这位客户的资料和 2 条记录会一起删除，不能恢复。");
    await userEvent.click(screen.getByRole("button", { name: "删除客户" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(deletes()).toHaveLength(1);
  });

  it("明确拒绝：红色横幅“没有删除”加服务器的原因，替换黄色提醒", async () => {
    on(`GET ${SUMMARY}`, ok(summary(3, 1, ["李强"])));
    on("DELETE /leads/L1", fail(403, "只有录入人或管理员可以删除。"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "仍然删除" }));
    expect(await screen.findByText("没有删除")).toBeTruthy();
    expect(screen.getByText("只有录入人或管理员可以删除。")).toBeTruthy();
    expect(screen.queryByText(/别人录的/)).toBeNull();
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("没有回应 → 重新读取客户：已经不在（404）按成功处理", async () => {
    on(`GET ${SUMMARY}`, ok(summary(1)));
    on("DELETE /leads/L1", fail(0, "网络不通"));
    on("GET /leads/L1", fail(404, "请求的资源不存在。"));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "删除客户" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
  });

  it("客户还在 → “再删除一次”；重新读取也失败 → “重新确认”只重新读取，不再发删除，不显示“先不删除”", async () => {
    on(`GET ${SUMMARY}`, ok(summary(1)));
    on("DELETE /leads/L1", fail(503), fail(0, "连接超时，请检查后端状态后重试。", "TIMEOUT"));
    on("GET /leads/L1", ok({ id: "L1" }), fail(0, "连接超时", "TIMEOUT"), fail(404));
    open();
    await userEvent.click(await screen.findByRole("button", { name: "删除客户" }));
    expect(await screen.findByText("这位客户还在，请再删除一次。")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "再删除一次" }));
    expect(await screen.findByText("没能确认是否删除成功")).toBeTruthy();
    expect(screen.getByText("连接超时，请重新确认。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "先不删除" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "重新确认" }));
    await waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    expect(deletes()).toHaveLength(2); // “重新确认”没有再发删除
  });
});

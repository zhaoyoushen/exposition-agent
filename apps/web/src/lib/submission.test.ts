import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./api-client";
import { checkReceipt, createSubmission, isUnclear, submitWithReceipt } from "./submission";

vi.mock("./supabase", () => ({ getSupabase: () => ({}) }));

function ids() {
  let n = 0;
  return () => `id-${++n}`;
}

describe("createSubmission", () => {
  it("同一次操作的重试复用同一个编号，finish 后的新操作换新编号", () => {
    const submission = createSubmission(ids());
    expect(submission.id()).toBe("id-1");
    expect(submission.id()).toBe("id-1");
    submission.finish();
    expect(submission.id()).toBe("id-2");
  });
});

describe("isUnclear", () => {
  it("没有回应、超时、5xx 不明确；4xx 是明确的拒绝", () => {
    expect(isUnclear(new ApiError("连接不上", 0))).toBe(true);
    expect(isUnclear(new ApiError("服务器出错", 502))).toBe(true);
    expect(isUnclear(new TypeError("fetch failed"))).toBe(true);
    expect(isUnclear(new ApiError("草稿已变化", 409))).toBe(false);
    expect(isUnclear(new ApiError("校验错误", 422))).toBe(false);
  });
});

describe("checkReceipt", () => {
  it("查到回执 → 已处理", async () => {
    const query = vi.fn().mockResolvedValue({ accepted: ["a"] });
    expect(await checkReceipt("a", query)).toEqual({ status: "done" });
    expect(query).toHaveBeenCalledWith(["a"]);
  });

  it("没有回执 → 没有处理", async () => {
    const query = vi.fn().mockResolvedValue({ accepted: [] });
    expect(await checkReceipt("a", query)).toEqual({ status: "not_done" });
  });

  it("查询失败 → 没能确认，并带上原因", async () => {
    const offline = vi.fn().mockRejectedValue(new ApiError("暂时无法连接", 0));
    expect(await checkReceipt("a", offline)).toEqual({ status: "unknown", reason: "no_response" });
    const timeout = vi.fn().mockRejectedValue(new ApiError("连接超时，请再试一次。", 0));
    expect(await checkReceipt("a", timeout)).toEqual({ status: "unknown", reason: "timeout" });
    const server = vi.fn().mockRejectedValue(new ApiError("服务暂时不可用", 503));
    expect(await checkReceipt("a", server)).toEqual({ status: "unknown", reason: "server_error" });
    const garbage = vi.fn().mockResolvedValue("<html>");
    expect(await checkReceipt("a", garbage)).toEqual({ status: "unknown", reason: "unreadable" });
  });
});

describe("submitWithReceipt", () => {
  it("直接成功：返回结果，下一次操作换新编号", async () => {
    const submission = createSubmission(ids());
    const send = vi.fn().mockResolvedValue({ ok: true });
    const query = vi.fn();
    expect(await submitWithReceipt(submission, send, query)).toEqual({
      status: "succeeded",
      result: { ok: true },
    });
    expect(send).toHaveBeenCalledWith("id-1");
    expect(query).not.toHaveBeenCalled();
    expect(submission.id()).toBe("id-2");
  });

  it("结果不明确、查到回执：按成功处理（页面再读取资源）", async () => {
    const submission = createSubmission(ids());
    const send = vi.fn().mockRejectedValue(new ApiError("连接超时", 0));
    const query = vi.fn().mockResolvedValue({ accepted: ["id-1"] });
    expect(await submitWithReceipt(submission, send, query)).toEqual({ status: "confirmed" });
    expect(query).toHaveBeenCalledWith(["id-1"]);
    expect(submission.id()).toBe("id-2");
  });

  it("结果不明确、没有回执：没有处理，再试一次复用同一个编号", async () => {
    const submission = createSubmission(ids());
    const send = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("服务暂时不可用", 502))
      .mockResolvedValueOnce({ ok: true });
    const query = vi.fn().mockResolvedValue({ accepted: [] });
    expect(await submitWithReceipt(submission, send, query)).toEqual({ status: "not_done" });
    expect(await submitWithReceipt(submission, send, query)).toEqual({
      status: "succeeded",
      result: { ok: true },
    });
    expect(send.mock.calls).toEqual([["id-1"], ["id-1"]]);
  });

  it("查询也失败：没能确认，保留编号，重试仍用同一个编号", async () => {
    const submission = createSubmission(ids());
    const send = vi.fn().mockRejectedValue(new ApiError("暂时无法连接", 0));
    const query = vi.fn().mockRejectedValue(new ApiError("暂时无法连接", 0));
    expect(await submitWithReceipt(submission, send, query)).toEqual({
      status: "unknown",
      reason: "no_response",
    });
    await submitWithReceipt(submission, send, query);
    expect(send.mock.calls).toEqual([["id-1"], ["id-1"]]);
    expect(query.mock.calls).toEqual([[["id-1"]], [["id-1"]]]);
  });

  it("明确的拒绝（4xx）：不查询，返回错误，下一次操作换新编号", async () => {
    const submission = createSubmission(ids());
    const rejection = new ApiError("草稿已变化", 409);
    const send = vi.fn().mockRejectedValue(rejection);
    const query = vi.fn();
    expect(await submitWithReceipt(submission, send, query)).toEqual({
      status: "rejected",
      error: rejection,
    });
    expect(query).not.toHaveBeenCalled();
    expect(submission.id()).toBe("id-2");
  });
});

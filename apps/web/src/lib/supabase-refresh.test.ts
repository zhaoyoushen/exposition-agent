import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { takeRefreshRefusal } from "./login-refusal";
import { AUTH_STORAGE_KEY, AUTH_TIMEOUT_MS, authFetch } from "./supabase";

/*
 * 换新登录（refresh token）的请求：只有认证服务自己的明确拒绝才原样交给 auth-js（它随后删掉登录），
 * 其他回答一律按“没有回应”，登录留着（EA-M1A-04，草案 2.1）。fetch 是替身，不连网。
 */
const URL = "http://127.0.0.1:54399/auth/v1/token?grant_type=refresh_token";
// 429 的等待记在模块里：每条用例往后挪两小时，互不影响。
let now = Date.parse("2026-03-12T09:00:00Z");
const SESSION = {
  access_token: "new",
  refresh_token: "r2",
  token_type: "bearer",
  expires_in: 3600,
  user: { id: "user-1" },
};
const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () =>
        new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers }),
    );
const refresh = () => authFetch(URL, { method: "POST" });
const store = (expiresAt: number) =>
  localStorage.setItem(
    AUTH_STORAGE_KEY,
    JSON.stringify({ refresh_token: "r1", expires_at: expiresAt / 1000, user: { id: "user-1" } }),
  );

beforeEach(() => {
  now += 2 * 3600_000;
  vi.useFakeTimers({ now });
  store(now - 60_000);
  takeRefreshRefusal();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

describe("什么算明确拒绝", () => {
  it.each([
    [400, { code: 400, error_code: "refresh_token_not_found", msg: "x" }],
    [400, { code: "validation_failed", message: "x" }],
    [401, { error_code: "bad_jwt" }],
    [403, { error_code: "user_banned" }],
    [404, { error_code: "user_not_found" }],
    [422, { error_code: "validation_failed" }],
  ])("%i 带认证服务的错误码：原样交回，并记下是本页收到的", async (status, body) => {
    answer(status, body);
    const response = await refresh();
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(body);
    expect(takeRefreshRefusal()).toBe(true);
    expect(takeRefreshRefusal()).toBe(false); // 只取一次
  });

  it.each([
    ["403 网页（代理、登录页）", 403, "<html></html>"],
    ["400 网页", 400, "<html></html>"],
    ["401 JSON 但没有文字错误码", 401, { code: 401, msg: "x" }],
    ["404 空回答", 404, ""],
    ["408", 408, { error_code: "request_timeout" }],
    ["409", 409, { error_code: "conflict" }],
    ["500 带错误码", 500, { error_code: "unexpected_failure" }],
    ["503", 503, ""],
    ["504", 504, { error_code: "request_timeout" }],
    ["200 登录页", 200, "<html></html>"],
    ["200 没有登录", 200, {}],
    ["200 缺刷新令牌", 200, { ...SESSION, refresh_token: undefined }],
  ])("%s：按没有回应，不算拒绝", async (_name, status, body) => {
    answer(status, body);
    await expect(refresh()).rejects.toThrow();
    expect(takeRefreshRefusal()).toBe(false);
  });

  it("200 带着登录：原样交回", async () => {
    answer(200, SESSION);
    expect(await (await refresh()).json()).toEqual(SESSION);
  });

  it("访问令牌还能用时被拒绝：交回但不记（auth-js 这时保留登录）", async () => {
    store(now + 60_000);
    answer(400, { error_code: "refresh_token_not_found" });
    expect((await refresh()).status).toBe(400);
    expect(takeRefreshRefusal()).toBe(false);
  });
});

describe("最多等 15 秒", () => {
  const outcome = async (promise: Promise<unknown>) => {
    let result = "还在等";
    promise.then(
      () => (result = "回答"),
      () => (result = "放弃"),
    );
    await vi.advanceTimersByTimeAsync(AUTH_TIMEOUT_MS - 1);
    const before = result;
    await vi.advanceTimersByTimeAsync(1);
    return [before, result];
  };

  it("连接挂住：到时中止请求", async () => {
    let signal: AbortSignal | null | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      signal = init?.signal;
      return new Promise(() => {});
    });
    expect(await outcome(refresh())).toEqual(["还在等", "放弃"]);
    expect(signal?.aborted).toBe(true);
  });

  it("回答头到了、正文卡住：也在 15 秒放弃", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    );
    expect(await outcome(refresh())).toEqual(["还在等", "放弃"]);
  });
});

describe("429：这段时间里不再发", () => {
  const sentAfter = async (wait: number) => {
    const fetchSpy = vi.mocked(globalThis.fetch);
    const before = fetchSpy.mock.calls.length;
    vi.setSystemTime(now + wait);
    await refresh().catch(() => undefined);
    return fetchSpy.mock.calls.length - before;
  };
  it.each([
    ["Retry-After: 40", { "Retry-After": "40" }, 40],
    ["没有 Retry-After：60 秒", {}, 60],
    ["日期写法不认：60 秒", { "Retry-After": "Thu, 12 Mar 2026 12:00:00 GMT" }, 60],
    ["小数不认：60 秒", { "Retry-After": "1.5" }, 60],
    ["0：至少 1 秒", { "Retry-After": "0" }, 1],
    ["一天：最多 10 分钟", { "Retry-After": "86400" }, 600],
  ] as [string, Record<string, string>, number][])("%s", async (_name, headers, seconds) => {
    answer(429, { error_code: "over_request_rate_limit" }, headers);
    await expect(refresh()).rejects.toThrow();
    expect(takeRefreshRefusal()).toBe(false);
    expect(await sentAfter(seconds * 1000 - 1)).toBe(0);
    expect(await sentAfter(seconds * 1000)).toBe(1);
  });
});

it("登录、退出等别的请求不受影响：403 网页原样交回", async () => {
  answer(403, "<html></html>");
  const response = await authFetch("http://127.0.0.1:54399/auth/v1/token?grant_type=password");
  expect(response.status).toBe(403);
});

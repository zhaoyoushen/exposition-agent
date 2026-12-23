import { afterEach, describe, expect, it, vi } from "vitest";
import { loginReachable } from "./sign-out";
import { authFetch, LOGOUT_TIMEOUT_MS, takeLogoutOutcome } from "./supabase";

/**
 * 离线退出后“去登录”和自动转登录页的共同条件（PO 验收 8、Designer 2026-12-23）：
 * 只有真的请求到 `/login`（2xx）才算打得开，绝不把人送到浏览器的离线页。
 */
describe("loginReachable", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("navigator.onLine 为 false：不发请求，打不开", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetchImpl = vi.fn();
    expect(await loginReachable(fetchImpl as unknown as typeof fetch)).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("网卡连上了（online）但请求失败：打不开", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await loginReachable(fetchImpl as unknown as typeof fetch)).toBe(false);
  });

  it("服务器回 503：打不开", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const fetchImpl = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    expect(await loginReachable(fetchImpl as unknown as typeof fetch)).toBe(false);
  });

  it("超时（约 5 秒）：打不开", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const fetchImpl = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
        ),
    );
    expect(await loginReachable(fetchImpl as unknown as typeof fetch, 20)).toBe(false);
  });

  it("请求到了（200）：打得开；GET、不走缓存、不带 cookie", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const fetchImpl = vi.fn().mockResolvedValue(new Response("<html></html>", { status: 200 }));
    expect(await loginReachable(fetchImpl as unknown as typeof fetch)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledWith(
      "/login",
      expect.objectContaining({ method: "GET", cache: "no-store", credentials: "omit" }),
    );
  });
});

describe("loginReachable（“去登录”按钮：不看 navigator.onLine）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("onLine 误报 false、服务器到得了：真的请求一次，打得开", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const fetchImpl = vi.fn().mockResolvedValue(new Response("", { status: 200 }));
    expect(await loginReachable(fetchImpl as unknown as typeof fetch, undefined, true)).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("authFetch（退出请求的原始结果和 5 秒时限）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  const logout = "http://127.0.0.1:54399/auth/v1/logout?scope=local";

  it("收到 HTTP 回答（500 也算）：response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 500 }));
    await authFetch(logout, { method: "POST" });
    expect(takeLogoutOutcome()).toBe("response");
  });

  it("fetch 失败：network", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(authFetch(logout, { method: "POST" })).rejects.toThrow();
    expect(takeLogoutOutcome()).toBe("network");
  });

  it("卡住：5 秒后中止，timeout", async () => {
    vi.useFakeTimers();
    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
        ),
    );
    const pending = authFetch(logout, { method: "POST" });
    const settled = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(LOGOUT_TIMEOUT_MS);
    await settled;
    expect(takeLogoutOutcome()).toBe("timeout");
  });

  it("别的认证请求不加时限、不记结果", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    await authFetch("http://127.0.0.1:54399/auth/v1/token?grant_type=password", { method: "POST" });
    expect(takeLogoutOutcome()).toBeNull();
  });
});

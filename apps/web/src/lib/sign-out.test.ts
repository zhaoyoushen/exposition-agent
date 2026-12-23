import { afterEach, describe, expect, it, vi } from "vitest";
import { loginReachable } from "./sign-out";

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

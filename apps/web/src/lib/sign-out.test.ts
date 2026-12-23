import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAccountRecords, deleteMeta } from "./local-queue/store";
import { loginReachable, refreshImpossible, signOutWithStatus } from "./sign-out";
import {
  AUTH_STORAGE_KEY,
  authFetch,
  getSupabase,
  LOGOUT_TIMEOUT_MS,
  takeLogoutOutcome,
} from "./supabase";

vi.mock("./local-queue/store", () => ({
  deleteMeta: vi.fn(async () => undefined),
  getMeta: vi.fn(async () => null),
  clearAccountRecords: vi.fn(async () => undefined),
}));

vi.mock("./supabase", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./supabase")>()),
  getSupabase: vi.fn(),
}));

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

describe("signOutWithStatus：离线且访问令牌已过期（架构师 2026-12-23）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it("signOut 返回错误、getSession 读不出会话、存储里还有会话：直接删掉，按离线处理，删账号数据", async () => {
    const userId = "7d1c0e4a-1111-4a2b-8c3d-000000000001";
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({
        access_token: "old",
        refresh_token: "r",
        expires_at: 1,
        user: { id: userId },
      }),
    );
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const signOut = vi.fn(async () => ({ error: { name: "AuthRetryableFetchError", status: 0 } }));
    const getSession = vi.fn(async () => ({ data: { session: null }, error: { message: "x" } }));
    vi.mocked(getSupabase).mockReturnValue({ auth: { signOut, getSession } } as never);

    const result = await signOutWithStatus();

    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBeNull();
    expect(result).toEqual({ failure: null, offline: true });
    expect(deleteMeta).toHaveBeenCalledWith(
      expect.arrayContaining([`shell:${userId}`, `notice_seen:${userId}`]),
    );
    expect(clearAccountRecords).toHaveBeenCalledWith(userId);
  });
});

describe("removeLegacyAuthKeys（旧存储键里的会话）", () => {
  afterEach(() => {
    localStorage.clear();
  });

  it("只删 sb-…-auth-token 和它的 -code-verifier，留下 ea-auth-session 和别的键", async () => {
    const { removeLegacyAuthKeys: remove } =
      await vi.importActual<typeof import("./supabase")>("./supabase");
    localStorage.setItem("sb-127-auth-token", "{}");
    localStorage.setItem("sb-127-auth-token-code-verifier", "v");
    localStorage.setItem("sb-abcdefghij-auth-token", "{}");
    localStorage.setItem(AUTH_STORAGE_KEY, "{}");
    localStorage.setItem("sb-127-auth-token-other", "keep");
    localStorage.setItem("ea08-other", "keep");
    expect(remove().sort()).toEqual([
      "sb-127-auth-token",
      "sb-127-auth-token-code-verifier",
      "sb-abcdefghij-auth-token",
    ]);
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe("{}");
    expect(localStorage.getItem("sb-127-auth-token-other")).toBe("keep");
    expect(localStorage.getItem("ea08-other")).toBe("keep");
    expect(localStorage.getItem("sb-127-auth-token")).toBeNull();
  });

  it("建客户端时删旧键，保留 ea-auth-session", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54399");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "test-key");
    localStorage.setItem("sb-127-auth-token", "{}");
    localStorage.setItem(AUTH_STORAGE_KEY, "{}");
    const real = await vi.importActual<typeof import("./supabase")>("./supabase");
    real.getSupabase();
    expect(localStorage.getItem("sb-127-auth-token")).toBeNull();
    expect(localStorage.getItem(AUTH_STORAGE_KEY)).toBe("{}");
    vi.unstubAllEnvs();
  });
});

describe("refreshImpossible（放弃时要不要等同步这一轮）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });
  const store = (expiresInSeconds: number) =>
    localStorage.setItem(
      AUTH_STORAGE_KEY,
      JSON.stringify({ expires_at: Math.floor(Date.now() / 1000) + expiresInSeconds }),
    );

  it("在线、令牌能刷新：false（照旧等）", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    store(-600);
    expect(refreshImpossible()).toBe(false);
  });

  it("离线、令牌还新：false", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    store(3600);
    expect(refreshImpossible()).toBe(false);
  });

  it("离线、令牌已过期或在 90 秒余量内：true", () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    store(-600);
    expect(refreshImpossible()).toBe(true);
    store(60);
    expect(refreshImpossible()).toBe(true);
  });
});

describe("authFetch：退出之后不再发刷新令牌的请求", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });
  const refresh = "http://127.0.0.1:54399/auth/v1/token?grant_type=refresh_token";

  it("存储里没有会话：不发，按网络失败", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    await expect(authFetch(refresh, { method: "POST" })).rejects.toThrow();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("存储里有会话：照常发", async () => {
    localStorage.setItem(AUTH_STORAGE_KEY, "{}");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    await authFetch(refresh, { method: "POST" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

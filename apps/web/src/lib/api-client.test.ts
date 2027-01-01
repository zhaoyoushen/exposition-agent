import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiRequest,
  CANCELLED,
  resetMembership,
  SESSION_UNREACHABLE,
  streamTranscription,
} from "./api-client";
import { setLoginRefused } from "./login-refusal";

const signedIn = async (): Promise<unknown> => ({
  data: { session: { access_token: "token", user: { id: "user-a" } } },
  error: null,
});
const auth = { getSession: signedIn };
vi.mock("./supabase", () => ({ getSupabase: () => ({ auth }) }));

/** 发出前的最后核对（架构师审阅 568232d）：在读完令牌之后、fetch 之前。 */
describe("apiRequest beforeSend", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("返回 false：不发 /api/v1 请求，抛 CANCELLED", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    await expect(
      apiRequest("/me", {}, { expectedUser: "user-a", beforeSend: () => false }),
    ).rejects.toMatchObject({ code: CANCELLED });
    expect(fetchSpy.mock.calls.filter(([url]) => String(url).startsWith("/api/v1"))).toEqual([]);
  });

  it("在读完令牌之后才问；返回 true 照常发", async () => {
    const order: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      order.push("fetch");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    await apiRequest(
      "/me",
      {},
      {
        beforeSend: async () => {
          order.push("guard");
          return true;
        },
      },
    );
    expect(order).toEqual(["guard", "fetch"]);
  });
});

/** 429 的 Retry-After 要能传到本机队列（架构师 PR A 规则 3）：只读整数秒。 */
describe("Retry-After", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetMembership();
  });

  function answer(status: number, retryAfter?: string) {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: { code: "X", message: "m" } }), {
          status,
          headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
        }),
    );
  }

  it.each([
    ["40", 40],
    ["0", 0],
    [undefined, undefined],
    ["Wed, 21 Oct 2026 07:28:00 GMT", undefined],
    ["1.5", undefined],
    ["-3", undefined],
  ])("%s → %s", async (header, expected) => {
    answer(429, header);
    const error = await apiRequest("/me").catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 429 });
    expect((error as { retryAfter?: number }).retryAfter).toBe(expected);
  });

  it("请求前自动读 /me 收到 429 时也带着", async () => {
    answer(429, "40");
    await expect(apiRequest("/exhibitions")).rejects.toMatchObject({ status: 429, retryAfter: 40 });
  });

  it("页面直接转写收到 429：和 503 走同一条路、同一句话", async () => {
    const failure = async (status: number) => {
      resetMembership();
      vi.spyOn(globalThis, "fetch").mockImplementation(async (url) =>
        String(url).endsWith("/me")
          ? new Response(JSON.stringify({ membership_epoch: "e1" }))
          : new Response("{}", { status }),
      );
      return streamTranscription("/x", new Blob(["a"]), () => {}).catch((e: Error) => e.message);
    };
    expect(await failure(429)).toBe(await failure(503));
  });
});

/** 登录存着、这时换不了新的（EA-M1A-04，草案 2.4）：什么都没发，说的是网络的原因，不说“请先登录”。 */
describe("登录还没恢复：SESSION_UNREACHABLE", () => {
  const NO_SESSION = { data: { session: null }, error: null };
  const call = {
    apiRequest: () => apiRequest("/me"),
    streamTranscription: () =>
      streamTranscription("/x", new Blob(["a"], { type: "audio/webm" }), () => undefined),
  };
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse("2026-03-12T09:00:00Z") });
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    auth.getSession = signedIn;
    setLoginRefused(false);
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const store = () =>
    localStorage.setItem(
      "ea-auth-session",
      JSON.stringify({ expires_at: Date.now() / 1000 - 60, user: { id: "user-a" } }),
    );
  const unreachable = {
    status: 0,
    code: SESSION_UNREACHABLE,
    message: "连接不上，请检查网络后再试一次。",
    noVerdict: true,
  };

  it.each(["apiRequest", "streamTranscription"] as const)(
    "%s：存着登录 → 网络的原因；真的没有登录 → 401",
    async (name) => {
      auth.getSession = async () => NO_SESSION;
      store();
      await expect(call[name]()).rejects.toMatchObject(unreachable);
      localStorage.clear();
      await expect(call[name]()).rejects.toMatchObject({ status: 401, message: "请先登录。" });
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["apiRequest", 8_000],
    ["streamTranscription", 90_000],
  ] as const)("%s：等登录也算在这次请求的时限里", async (name, limit) => {
    auth.getSession = () => new Promise(() => {});
    store();
    const result = call[name]().catch((error: unknown) => error);
    let done = false;
    void result.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(limit - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject(unreachable);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("登录在这一页上被明确拒绝以后：不读登录、什么都不发，不说“请先登录”", async () => {
    auth.getSession = vi.fn(signedIn);
    setLoginRefused(true);
    for (const send of Object.values(call))
      await expect(send()).rejects.toMatchObject({
        status: 401,
        message: "登录已过期，请重新登录。",
      });
    expect(auth.getSession).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

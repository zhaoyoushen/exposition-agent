import { afterEach, describe, expect, it, vi } from "vitest";
import { apiRequest, CANCELLED, resetMembership, streamTranscription } from "./api-client";

vi.mock("./supabase", () => ({
  getSupabase: () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "token", user: { id: "user-a" } } },
        error: null,
      }),
    },
  }),
}));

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

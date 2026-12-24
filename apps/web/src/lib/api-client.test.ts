import { afterEach, describe, expect, it, vi } from "vitest";
import { apiRequest, CANCELLED } from "./api-client";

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

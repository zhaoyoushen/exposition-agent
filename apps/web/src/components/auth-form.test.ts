import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({ getSupabase: vi.fn(), authMessage: (text: string) => text }));
const { safeNext } = await import("./auth-form");

describe("safeNext：登录后跳转只接受站内已登录路径", () => {
  it("默认进入记录首页", () => {
    expect(safeNext(null)).toBe("/record");
  });

  it("接受外壳路由和旧展会链接", () => {
    for (const path of [
      "/record",
      "/inbox",
      "/leads",
      "/leads/0b6c2a3e-1111-4c2b-9a0e-000000000001",
      "/me",
      "/me/exhibitions",
      "/me/exhibitions/new",
      "/exhibitions",
      "/exhibitions/0b6c2a3e-1111-4c2b-9a0e-000000000001/notes",
    ])
      expect(safeNext(path)).toBe(path);
  });

  it("拒绝外部地址和未知路径", () => {
    for (const path of ["https://evil.test", "//evil.test", "/record/../x", "/admin", "/leads/x?y"])
      expect(safeNext(path)).toBe("/record");
  });
});

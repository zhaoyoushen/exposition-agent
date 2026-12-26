import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase", () => ({
  getSupabase: vi.fn(),
  AUTH_TIMED_OUT: "t",
  authMessage: (text: string) => text,
}));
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

describe("validateAuth：登录、注册表单的前端校验（EA-20 第 8 条，tokens.md §6）", () => {
  it("空的邮箱和密码给出中文说明", async () => {
    const { validateAuth } = await import("./auth-form");
    expect(validateAuth("login", { email: " ", password: "" })).toEqual({
      email: "请填写邮箱",
      password: "请填写密码",
    });
    expect(validateAuth("reset", { email: "", password: "" })).toEqual({
      password: "请填写新密码",
    });
    expect(validateAuth("forgot", { email: "", password: "" })).toEqual({ email: "请填写邮箱" });
  });

  it("邮箱格式、密码长度；登录不检查最短长度", async () => {
    const { validateAuth } = await import("./auth-form");
    expect(validateAuth("register", { email: "lena", password: "short" })).toEqual({
      email: "请填写完整的邮箱地址，例如 name@example.com",
      password: "密码至少 8 个字符",
    });
    expect(validateAuth("login", { email: " lena@example.test ", password: "short" })).toEqual({});
    expect(validateAuth("register", { email: "a@b.co", password: "x".repeat(130) })).toEqual({
      password: "最多 128 个字符，现在多了 2 个。",
    });
  });
});

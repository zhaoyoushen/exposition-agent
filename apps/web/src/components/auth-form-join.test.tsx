import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * EA-03b 第 21–26 条在注册页这一侧：从 /join 进入注册（next=/join），注册成功但需要确认邮箱时，
 * 不在注册页显示提示，而是把邮箱和密码放进内存持有处、用应用内导航回到 /join；
 * 普通注册（没有 next=/join）行为不变；登录和注册互相切换时保留 next。
 */

const signUp = vi.fn();
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({ auth: { signUp } }),
  AUTH_TIMED_OUT: "auth request timed out",
  authMessage: (text: string) => text,
}));
vi.mock("./auth-provider", () => ({
  useAuth: () => ({ session: null, loading: false, error: null }),
}));
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { AuthForm } = await import("./auth-form");
const { peekSignup, clearSignup, setPrefillEmail } = await import("@/lib/pending-signup");

beforeEach(() => {
  signUp.mockReset().mockResolvedValue({ data: { session: null }, error: null });
  router.push.mockClear();
  router.replace.mockClear();
  clearSignup();
  sessionStorage.clear();
  localStorage.clear();
});
afterEach(cleanup);

async function register(email: string, password: string) {
  await userEvent.type(screen.getByLabelText("邮箱"), email);
  await userEvent.type(screen.getByLabelText("密码"), password);
  await userEvent.click(screen.getByRole("button", { name: "注册" }));
}

describe("从邀请页注册", () => {
  it("需要确认邮箱：回到 /join（应用内导航），邮箱和密码只在内存里", async () => {
    window.history.replaceState(null, "", "/register?next=/join");
    render(<AuthForm mode="register" />);
    await register("lena@example.com", "S3cret-pass-word");
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/join"));
    expect(peekSignup()).toEqual({ email: "lena@example.com", password: "S3cret-pass-word" });
    for (const store of [
      JSON.stringify({ ...sessionStorage }),
      JSON.stringify({ ...localStorage }),
      document.cookie,
      window.location.href,
    ])
      expect(store).not.toContain("S3cret-pass-word");
  });

  it("普通注册（没有 next=/join）：同一页换成输入验证码，不进持有处", async () => {
    window.history.replaceState(null, "", "/register");
    render(<AuthForm mode="register" />);
    await register("a@example.com", "S3cret-pass-word");
    expect(await screen.findByRole("heading", { name: "输入验证码" })).toBeTruthy();
    // 确认邮件里没有链接，也不再告诉服务器跳转地址。
    expect(signUp).toHaveBeenCalledWith({ email: "a@example.com", password: "S3cret-pass-word" });
    expect(peekSignup()).toBeNull();
    expect(router.push).not.toHaveBeenCalled();
  });

  it("“重新注册”带来的邮箱预填，密码不预填；登录和注册链接保留 next=/join", async () => {
    window.history.replaceState(null, "", "/register?next=/join");
    setPrefillEmail("lena@example.com");
    render(<AuthForm mode="register" />);
    await waitFor(() =>
      expect((screen.getByLabelText("邮箱") as HTMLInputElement).value).toBe("lena@example.com"),
    );
    expect((screen.getByLabelText("密码") as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("link", { name: "登录" }).getAttribute("href")).toBe(
      "/login?next=%2Fjoin",
    );
    // 注册页不再链接到自己（EA-20 第 10 条）；登录页同理不再出现“登录”链接。
    expect(screen.queryByRole("link", { name: "注册账号" })).toBeNull();
  });
});

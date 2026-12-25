import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * 验证码页面的状态和文案（EA-SEC-06，states.md §8.3，样稿 26）。Auth 服务是替身；
 * 真实服务的回答在 tests/auth-codes.spec.ts 里核对。
 */
const ME = { id: "u-1", email: "lena@example.com" };
const authState = vi.hoisted(() => ({
  value: { session: null as unknown, loading: false, error: null as string | null },
}));
const auth = {
  verifyOtp: vi.fn(),
  resend: vi.fn(),
  resetPasswordForEmail: vi.fn(),
  updateUser: vi.fn(),
  getSession: vi.fn(),
  signUp: vi.fn(),
  signInWithPassword: vi.fn(),
};
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({ auth }),
  AUTH_TIMED_OUT: "auth request timed out",
  authMessage: (text: string) => text,
  resolveSupabaseUrl: () => undefined,
}));
vi.mock("@/components/auth-provider", () => ({ useAuth: () => authState.value }));
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { CodeStep } = await import("./code-step");
const { ForgotPassword } = await import("./forgot-password");
const { SetPassword } = await import("./set-password");
const { OldLink } = await import("./old-link");
const { AuthForm } = await import("@/components/auth-form");
const { markRecovered, recoveredRecently, recordSent, RECOVERY_MARK_KEY, secondsUntilResend } =
  await import("@/lib/email-code");
const { arrivedWithOldLink, forgetOldLink, stripAddressCredentials } =
  await import("@/lib/address-credentials");
const { setPrefillEmail } = await import("@/lib/pending-signup");
const { takeFlashNotice } = await import("@/lib/flash-notice");

const network = { message: "Failed to fetch", status: 0 };
const timeout = { message: "auth request timed out", status: 0 };
const server = { message: "{}", status: 503 };
const tooSoon = { code: "over_email_send_rate_limit", status: 429, message: "security purposes" };
const reasons = [
  ["连接不上，请检查网络后再试一次。", network],
  ["连接超时，请再试一次。", timeout],
  ["服务暂时不可用，请稍后再试。", server],
] as const;

let n = 0;
/** 每个用例用新邮箱：发送时间按邮箱记在模块内存里。 */
const freshEmail = () => `p${(n += 1)}@example.com`;
const click = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const codeInput = () => screen.getByLabelText("验证码") as HTMLInputElement;

beforeEach(() => {
  for (const mock of Object.values(auth)) mock.mockReset();
  auth.getSession.mockResolvedValue({ data: { session: { user: ME } }, error: null });
  auth.verifyOtp.mockResolvedValue({ data: { user: ME, session: { user: ME } }, error: null });
  auth.updateUser.mockResolvedValue({ error: null });
  auth.resend.mockResolvedValue({ error: null });
  auth.resetPasswordForEmail.mockResolvedValue({ error: null });
  router.push.mockClear();
  router.replace.mockClear();
  authState.value = { session: null, loading: false, error: null };
  sessionStorage.clear();
  takeFlashNotice();
  forgetOldLink();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderCode(props: Partial<Parameters<typeof CodeStep>[0]> = {}) {
  const handlers = {
    onDone: vi.fn(),
    onChangeEmail: vi.fn(),
    onLogin: vi.fn(),
    onFinishing: vi.fn(),
  };
  const email = props.email ?? freshEmail();
  render(<CodeStep kind="recovery" email={email} {...handlers} {...props} />);
  return { ...handlers, email };
}

describe("输入验证码", () => {
  it("进来时焦点在输入框；数字键盘和系统自动填；粘贴去掉空格只留数字", async () => {
    renderCode();
    expect(document.activeElement).toBe(codeInput());
    expect(codeInput().getAttribute("inputmode")).toBe("numeric");
    expect(codeInput().getAttribute("autocomplete")).toBe("one-time-code");
    await userEvent.paste(" 482 160 x");
    expect(codeInput().value).toBe("482160");
  });

  it("没填、不足 6 位：不发请求，焦点回到输入框；填够才去掉说明", async () => {
    renderCode();
    await click("下一步");
    expect(screen.getByText("请填写邮件里的 6 位数字")).toBeTruthy();
    await userEvent.type(codeInput(), "4821");
    expect(screen.getByText("请填写邮件里的 6 位数字")).toBeTruthy();
    await userEvent.type(codeInput(), "60");
    expect(screen.queryByText("请填写邮件里的 6 位数字")).toBeNull();
    expect(auth.verifyOtp).not.toHaveBeenCalled();
  });

  it("不对或已过期：同一句说明，数字留着并选中", async () => {
    auth.verifyOtp.mockResolvedValue({ data: {}, error: { code: "otp_expired", status: 403 } });
    const { onDone, onFinishing } = renderCode();
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
    expect(
      await screen.findByText("验证码不对，或者已经过期。请核对最新一封邮件，或重新发送。"),
    ).toBeTruthy();
    expect(codeInput().value).toBe("482160");
    expect(document.activeElement).toBe(codeInput());
    expect([codeInput().selectionStart, codeInput().selectionEnd]).toEqual([0, 6]);
    expect(onDone).not.toHaveBeenCalled();
    expect(onFinishing).toHaveBeenLastCalledWith(false);
  });

  it("尝试太频繁（429）：黄色横幅，“下一步”可以再点", async () => {
    auth.verifyOtp.mockResolvedValue({
      data: {},
      error: { code: "over_request_rate_limit", status: 429 },
    });
    renderCode();
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toBe("试得太频繁了请过几分钟再试。");
    await click("下一步");
    expect(auth.verifyOtp).toHaveBeenCalledTimes(2);
  });

  it.each(reasons)("没能确认验证码：%s", async (text, error) => {
    auth.verifyOtp.mockResolvedValue({ data: {}, error });
    renderCode();
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
    expect((await screen.findByRole("alert")).textContent).toBe(`没能确认验证码${text}`);
    expect(codeInput().value).toBe("482160");
  });

  it("验证中：其他都禁用", async () => {
    auth.verifyOtp.mockReturnValue(new Promise(() => {}));
    renderCode({ kind: "signup" });
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
    expect(screen.getByRole("button", { name: "正在验证" }).getAttribute("aria-busy")).toBe("true");
    expect(codeInput().disabled).toBe(true);
    for (const name of ["重新发送", "邮箱填错了，改一下", "去登录"])
      expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("重新发送倒计时每秒更新，60 秒到了恢复", () => {
    vi.useFakeTimers();
    const email = freshEmail();
    recordSent("recovery", email);
    renderCode({ email });
    const button = () => screen.getByRole("button", { name: /^重新发送/ }) as HTMLButtonElement;
    expect(button().textContent).toBe("重新发送（60 秒后）");
    act(() => void vi.advanceTimersByTime(2000));
    expect(button().textContent).toBe("重新发送（58 秒后）");
    expect(button().disabled).toBe(true);
    act(() => void vi.advanceTimersByTime(58_000));
    expect(button().textContent).toBe("重新发送");
    expect(button().disabled).toBe(false);
  });

  it("刚发过一封：蓝色横幅带剩余秒数，数到 0 换成“现在可以重新发送”，不收起", () => {
    vi.useFakeTimers();
    const email = freshEmail();
    recordSent("recovery", email, Date.now() - 15_000);
    renderCode({ email, recent: true });
    expect(screen.getByRole("status").textContent).toContain("刚发过一封，请用那封里的验证码。45");
    act(() => void vi.advanceTimersByTime(45_000));
    expect(screen.getByRole("status").textContent).toBe(
      "刚发过一封，请用那封里的验证码。现在可以重新发送。",
    );
  });

  it.each([
    ["成功", null],
    ["服务器说太频繁也按成功显示", tooSoon],
  ])("重新发送%s：蓝色横幅、清空、重新数 60 秒", async (_name, error) => {
    auth.resend.mockResolvedValue({ error });
    const { email } = renderCode({ kind: "signup" });
    await userEvent.type(codeInput(), "4821");
    await click("重新发送");
    expect((await screen.findByRole("status")).textContent).toBe(
      "已重新发送。请用最新一封里的验证码。",
    );
    expect(auth.resend).toHaveBeenCalledWith({ type: "signup", email });
    expect(codeInput().value).toBe("");
    expect(screen.getByRole("button", { name: "重新发送（60 秒后）" })).toBeTruthy();
  });

  it.each(reasons)("重新发送失败：%s 可以马上再点", async (text, error) => {
    auth.resetPasswordForEmail.mockResolvedValue({ error });
    renderCode();
    await click("重新发送");
    expect((await screen.findByRole("alert")).textContent).toBe(`没能确认邮件有没有发出${text}`);
    expect((screen.getByRole("button", { name: "重新发送" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("“去登录”只在注册确认时有", () => {
    renderCode();
    expect(screen.queryByRole("button", { name: "去登录" })).toBeNull();
    cleanup();
    renderCode({ kind: "signup" });
    expect(screen.getByRole("button", { name: "去登录" })).toBeTruthy();
  });
});

describe("注册时把密码设成刚填的那个", () => {
  const verify = async () => {
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
  };

  it("找回密码和从登录页过来（没有密码）时不设", async () => {
    const { onDone } = renderCode({ kind: "signup" });
    await verify();
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("u-1"));
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it("平常只注册一次：服务器说和现在的一样，按成功处理", async () => {
    auth.updateUser.mockResolvedValue({ error: { code: "same_password", status: 422 } });
    const { onDone } = renderCode({ kind: "signup", password: "last-typed" });
    await verify();
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("u-1"));
    expect(auth.updateUser).toHaveBeenCalledWith({ password: "last-typed" });
  });

  it.each(reasons)("失败：%s “再试一次”只重做设密码", async (text, error) => {
    auth.updateUser.mockResolvedValueOnce({ error });
    const { onDone } = renderCode({ kind: "signup", password: "last-typed" });
    await verify();
    expect(await screen.findByRole("heading", { name: "完成注册" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe(
      `邮箱已确认，密码还没设好${text}没设好的话，下次登录要用“忘记密码”重新设。`,
    );
    expect(screen.queryByLabelText("验证码")).toBeNull();
    expect(screen.queryByText("没收到？")).toBeNull();
    expect(onDone).not.toHaveBeenCalled();
    await click("再试一次");
    await waitFor(() => expect(onDone).toHaveBeenCalledWith("u-1"));
    expect(auth.verifyOtp).toHaveBeenCalledTimes(1);
    expect(auth.updateUser).toHaveBeenCalledTimes(2);
  });

  it("这时浏览器已经换成别人登录：绝不改别人的密码", async () => {
    auth.getSession.mockResolvedValue({ data: { session: { user: { id: "other" } } } });
    const { onDone } = renderCode({ kind: "signup", password: "last-typed" });
    await verify();
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    expect(auth.updateUser).not.toHaveBeenCalled();
  });
});

describe("找回密码", () => {
  it("页面脚本还没接管时就填好的邮箱（慢手机、自动填充）不会丢", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    container.innerHTML = renderToString(<ForgotPassword />);
    const email = freshEmail();
    container.querySelector("input")!.value = email;
    render(<ForgotPassword />, { container, hydrate: true });
    await click("发送验证码");
    expect(await screen.findByRole("heading", { name: "输入验证码" })).toBeTruthy();
    expect(auth.resetPasswordForEmail).toHaveBeenCalledWith(email);
  });

  const send = async (email: string) => {
    await userEvent.type(screen.getByLabelText("邮箱"), email);
    await click("发送验证码");
  };

  it("登录页填过的邮箱带过来；空和格式不对用原来的句子", async () => {
    setPrefillEmail("lena@example");
    render(<ForgotPassword />);
    expect((screen.getByLabelText("邮箱") as HTMLInputElement).value).toBe("lena@example");
    await click("发送验证码");
    expect(screen.getByText("请填写完整的邮箱地址，例如 name@example.com")).toBeTruthy();
    await userEvent.clear(screen.getByLabelText("邮箱"));
    expect(screen.getByText("请填写邮箱")).toBeTruthy();
    expect(auth.resetPasswordForEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["成功", null],
    ["服务器说太频繁、这个浏览器没有记录：一模一样，不显示提示", tooSoon],
  ])("发送%s：进入验证码页，从 60 秒数起", async (_name, error) => {
    auth.resetPasswordForEmail.mockResolvedValue({ error });
    render(<ForgotPassword />);
    await send(freshEmail());
    expect(await screen.findByRole("heading", { name: "输入验证码" })).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "重新发送（60 秒后）" })).toBeTruthy();
  });

  it.each(reasons)("发送失败：%s 留在这一页", async (text, error) => {
    auth.resetPasswordForEmail.mockResolvedValue({ error });
    render(<ForgotPassword />);
    await send(freshEmail());
    expect((await screen.findByRole("alert")).textContent).toBe(`没能确认邮件有没有发出${text}`);
    expect(screen.getByRole("heading", { name: "找回密码" })).toBeTruthy();
  });

  it("改一下再填同一个邮箱：不再请求，显示“刚发过一封”；刚发过注册的码不算", async () => {
    const email = freshEmail();
    recordSent("signup", email);
    render(<ForgotPassword />);
    await send(email);
    await screen.findByRole("heading", { name: "输入验证码" });
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(1);
    await click("邮箱填错了，改一下");
    expect((screen.getByLabelText("邮箱") as HTMLInputElement).value).toBe(email);
    await click("发送验证码");
    expect((await screen.findByRole("status")).textContent).toContain("刚发过一封");
    expect(auth.resetPasswordForEmail).toHaveBeenCalledTimes(1);
  });

  it("验证通过：留下标记，去设置新密码，next 带着", async () => {
    window.history.replaceState(null, "", "/forgot-password?next=/join&code=old");
    stripAddressCredentials();
    render(<ForgotPassword />);
    await send(freshEmail());
    await screen.findByRole("heading", { name: "输入验证码" });
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
    await waitFor(() =>
      expect(router.replace).toHaveBeenCalledWith("/reset-password?next=%2Fjoin"),
    );
    expect(recoveredRecently("u-1")).toBe(true);
    // 从旧链接来、重新获取了验证码：接下来的设置新密码页不能再当成旧链接
    expect(arrivedWithOldLink()).toBe(false);
  });
});

describe("设置新密码页什么时候显示表单", () => {
  const signedIn = (id = "u-1") =>
    (authState.value = { session: { user: { id } }, loading: false, error: null });
  const form = () => screen.queryByLabelText("新密码");

  it("已经登录、没有输过验证码：没有表单，回应用首页", async () => {
    signedIn();
    render(<SetPassword />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/record"));
    expect(form()).toBeNull();
  });

  it("没有登录：去忘记密码", async () => {
    render(<SetPassword />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/forgot-password"));
  });

  it.each([
    ["10 分钟内", 9 * 60_000 + 59_000, true],
    ["满 10 分钟", 10 * 60_000, false],
  ])("输对过验证码，%s（刷新后也一样）", async (_name, age, shown) => {
    signedIn();
    markRecovered("u-1", Date.now() - age);
    render(<SetPassword />);
    if (shown) expect(await screen.findByLabelText("新密码")).toBeTruthy();
    else await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/record"));
    expect(form() !== null).toBe(shown);
  });

  it("标记是另一个账号的：没有表单", async () => {
    signedIn("u-2");
    markRecovered("u-1");
    render(<SetPassword />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/record"));
    expect(form()).toBeNull();
  });

  it.each(["?code=abc", "?token=abc", "?error=x&error_code=otp_expired", "#access_token=x"])(
    "从旧链接 %s 打开：只显示说明，参数已从地址里去掉",
    async (suffix) => {
      signedIn();
      markRecovered("u-1");
      window.history.replaceState(null, "", `/reset-password${suffix}`);
      stripAddressCredentials();
      render(<SetPassword />);
      expect(await screen.findByRole("heading", { name: "这个链接不再使用" })).toBeTruthy();
      expect(form()).toBeNull();
      expect(window.location.href).toMatch(/\/reset-password$/);
      expect(router.replace).not.toHaveBeenCalled();
    },
  );
});

describe("设置新密码的提交", () => {
  const open = async () => {
    authState.value = { session: { user: ME }, loading: false, error: null };
    markRecovered("u-1");
    render(<SetPassword />);
    await screen.findByLabelText("新密码");
  };
  const fill = async (first: string, second: string) => {
    if (first) await userEvent.type(screen.getByLabelText("新密码"), first);
    if (second) await userEvent.type(screen.getByLabelText("再输一次新密码"), second);
    await click("保存新密码");
  };

  it("空着、太短、两次不一样", async () => {
    await open();
    await fill("", "");
    expect(screen.getByText("请填写新密码")).toBeTruthy();
    expect(screen.getByText("请再输一次新密码")).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByLabelText("新密码"));
    await fill("123456", "1234567");
    expect(screen.getByText("密码至少 8 个字符")).toBeTruthy();
    expect(screen.getByText("两次输入的密码不一样")).toBeTruthy();
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it("改成功：清掉标记，直接进应用，留下提示条", async () => {
    await open();
    await fill("new-password-1", "new-password-1");
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/record"));
    expect(auth.updateUser).toHaveBeenCalledWith({ password: "new-password-1" });
    expect(sessionStorage.getItem(RECOVERY_MARK_KEY)).toBeNull();
    expect(takeFlashNotice()?.text).toBe("密码已经改好");
  });

  it("和现在的密码一样：写在“新密码”下面", async () => {
    auth.updateUser.mockResolvedValue({ error: { code: "same_password", status: 422 } });
    await open();
    await fill("old-password-1", "old-password-1");
    expect(await screen.findByText("新密码不能和现在的密码一样，请换一个。")).toBeTruthy();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it.each(reasons)("没有明确结果：%s 再存一次得到“一样”说明已经改成", async (text, error) => {
    auth.updateUser
      .mockResolvedValueOnce({ error })
      .mockResolvedValueOnce({ error: { code: "same_password", status: 422 } });
    await open();
    await fill("new-password-1", "new-password-1");
    expect((await screen.findByRole("alert")).textContent).toBe(
      `没能确认密码有没有改成${text}填的内容还在。`,
    );
    expect((screen.getByLabelText("新密码") as HTMLInputElement).value).toBe("new-password-1");
    await click("保存新密码");
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/record"));
  });
});

describe("登录页和注册页", () => {
  const unconfirmed = async (email: string) => {
    auth.signInWithPassword.mockResolvedValue({
      error: { code: "email_not_confirmed", status: 400, message: "Email not confirmed" },
    });
    render(<AuthForm mode="login" />);
    await userEvent.type(screen.getByLabelText("邮箱"), email);
    await userEvent.type(screen.getByLabelText("密码"), "whatever-1");
    await click("登录");
    await screen.findByText("这个邮箱还没确认");
  };

  it("邮箱还没确认（26-19）：发送验证码 → 验证码页；验证后不改密码", async () => {
    const email = freshEmail();
    await unconfirmed(email);
    expect(screen.getByText("输入邮件里的验证码，就能完成注册。")).toBeTruthy();
    await click("发送验证码");
    await screen.findByRole("heading", { name: "输入验证码" });
    expect(auth.resend).toHaveBeenCalledWith({ type: "signup", email });
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith("/record"));
    expect(auth.updateUser).not.toHaveBeenCalled();
  });

  it("在登录页发送失败：红色横幅，还能再点", async () => {
    auth.resend.mockResolvedValueOnce({ error: network });
    await unconfirmed(freshEmail());
    await click("发送验证码");
    expect((await screen.findByRole("alert")).textContent).toContain("没能确认邮件有没有发出");
    await click("发送验证码");
    expect(await screen.findByRole("heading", { name: "输入验证码" })).toBeTruthy();
  });

  it("注册：60 秒内用同一邮箱换密码再注册，不再请求，以最后填的密码为准", async () => {
    auth.signUp.mockResolvedValue({ data: { session: null }, error: null });
    const email = freshEmail();
    render(<AuthForm mode="register" />);
    await userEvent.type(screen.getByLabelText("邮箱"), email);
    await userEvent.type(screen.getByLabelText("密码"), "password-A");
    await click("注册");
    await screen.findByRole("heading", { name: "输入验证码" });
    await click("邮箱填错了，改一下");
    expect((screen.getByLabelText("邮箱") as HTMLInputElement).value).toBe(email);
    await userEvent.type(screen.getByLabelText("密码"), "password-B");
    await click("注册");
    expect((await screen.findByRole("status")).textContent).toContain("刚发过一封");
    expect(auth.signUp).toHaveBeenCalledTimes(1);
    await userEvent.type(codeInput(), "482160");
    await click("下一步");
    await waitFor(() => expect(auth.updateUser).toHaveBeenCalledWith({ password: "password-B" }));
  });

  it("注册：服务器说太频繁，和发送成功一样进入验证码页", async () => {
    auth.signUp.mockResolvedValue({ data: { session: null }, error: tooSoon });
    const email = freshEmail();
    render(<AuthForm mode="register" />);
    await userEvent.type(screen.getByLabelText("邮箱"), email);
    await userEvent.type(screen.getByLabelText("密码"), "password-A");
    await click("注册");
    await screen.findByRole("heading", { name: "输入验证码" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(secondsUntilResend("signup", email)).toBeGreaterThan(55);
  });
});

it("旧的注册确认链接：只有“去登录”", () => {
  render(<OldLink kind="signup" />);
  expect(screen.getAllByRole("link").map((link) => link.textContent)).toEqual(["去登录"]);
});

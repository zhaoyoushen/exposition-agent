import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * EA-03b /join 流程（架构师验收 8–17、21–31）：真实的 JoinPage + team-api + api-client，
 * 只替换浏览器边界：Supabase 认证（会话、登录、退出）、fetch（后端接口）、路由。
 * 每个测试都检查 fetch 记录：/join 加载时只调用预览，只有点“加入”才调用接受。
 */

type Session = { access_token: string; user: { id: string; email: string } };

// ---- 登录状态：useAuth 的替身，可以在测试里切换（模拟另一个标签页登录、退出） ----
const auth = {
  state: { session: null as Session | null, loading: false, error: null },
  listeners: new Set<() => void>(),
  set(session: Session | null) {
    this.state = { session, loading: false, error: null };
    for (const l of this.listeners) l();
  },
};
vi.mock("@/components/auth-provider", () => ({
  useAuth: () =>
    useSyncExternalStore(
      (l) => {
        auth.listeners.add(l);
        return () => auth.listeners.delete(l);
      },
      () => auth.state,
    ),
}));

const supabaseAuth = {
  getSession: vi.fn(async () => ({ data: { session: auth.state.session }, error: null })),
  signInWithPassword: vi.fn(),
  verifyOtp: vi.fn(),
  updateUser: vi.fn(),
  signOut: vi.fn(async () => {
    auth.set(null);
    return { error: null };
  }),
};
vi.mock("@/lib/supabase", () => ({
  getSupabase: () => ({ auth: supabaseAuth }),
  AUTH_TIMED_OUT: "auth request timed out",
  authMessage: (text: string) => text,
}));

const router = { push: vi.fn(), replace: vi.fn() };
// 当前路径：根布局的 SignupRouteGuard 按它判断是否离开了 /join（S8）。
const route = { pathname: "/join" };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => route.pathname,
}));

const { JoinPage, PENDING_INVITE_KEY } = await import("./join-page");
const { holdSignup, peekSignup, takePrefillEmail } = await import("@/lib/pending-signup");
const { takeFlashNotice } = await import("@/lib/flash-notice");
const { forgetJoins } = await import("@/lib/join-in-flight");
const { SignupRouteGuard } = await import("@/components/signup-route-guard");

// ---- 后端替身：按路径排队的回应；记录每个请求 ----
type Reply = { status: number; body?: unknown } | "network" | Promise<never>;
const replies: Record<string, Reply[]> = {};
const calls: { url: string; body: string | null }[] = [];
const TOKEN = "Q2x4bF9yZWFsX3Rva2VuX2V4YW1wbGVfb25seQ-_ab";
const TEAM = "Nordwind 外贸";
const ME: Session = { access_token: "jwt", user: { id: "u-1", email: "lena@example.com" } };

function reply(path: string, ...items: Reply[]) {
  (replies[path] ??= []).push(...items);
}
const canJoin = (deletes = true): Reply => ({
  status: 200,
  body: { team_name: TEAM, status: "can_join", deletes_current_team: deletes },
});
const alreadyMember: Reply = {
  status: 200,
  body: { team_name: TEAM, status: "already_member", deletes_current_team: false },
};
const rejected = (code: string, status = 409): Reply => ({
  status,
  body: {
    error: {
      code,
      message: "x",
      retryable: false,
      ...(status === 409 ? { details: { team_name: TEAM } } : {}),
    },
  },
});
const joined: Reply = { status: 200, body: { team_name: TEAM, status: "joined" } };

const count = (path: string) => calls.filter((c) => c.url === `/api/v1${path}`).length;

beforeEach(() => {
  // 模块里的“正在路上的加入”（D4）属于上一个测试的页面，真实浏览器里刷新页面就没有了。
  forgetJoins();
  route.pathname = "/join";
  for (const key of Object.keys(replies)) delete replies[key];
  calls.length = 0;
  sessionStorage.clear();
  localStorage.clear();
  router.push.mockClear();
  router.replace.mockClear();
  supabaseAuth.signInWithPassword.mockReset();
  supabaseAuth.verifyOtp.mockReset();
  supabaseAuth.updateUser.mockReset().mockResolvedValue({ error: null });
  supabaseAuth.signOut.mockClear();
  takeFlashNotice();
  window.history.replaceState(null, "", "/join");
  auth.set(ME);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, body: (init?.body as string) ?? null });
      const path = url.replace("/api/v1", "");
      const next = replies[path]?.shift();
      if (!next) throw new Error(`unexpected request ${url}`);
      if (next === "network") throw new TypeError("Failed to fetch");
      if (next instanceof Promise) return next;
      return new Response(JSON.stringify(next.body ?? {}), {
        status: next.status,
        headers: { "Content-Type": "application/json" },
      });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openWithToken() {
  window.history.replaceState(null, "", `/join#t=${TOKEN}`);
  return render(<JoinPage />);
}

const joinButton = () => screen.getByRole("button", { name: "加入" });

describe("打开 /join（第 8、11、13、28、30 条）", () => {
  it("只调用预览，不调用接受；令牌只在请求体里，从地址栏去掉；没有读 /me", async () => {
    openWithToken();
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(count("/invites/preview")).toBe(1);
    expect(count("/invites/accept")).toBe(0);
    expect(count("/me")).toBe(0);
    expect(calls[0].body).toBe(JSON.stringify({ token: TOKEN }));
    expect(calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
    expect(window.location.hash).toBe("");
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(TOKEN);
    expect(localStorage.length).toBe(0);
    // 第 28 条：确认页显示当前账号（取自登录状态，没有额外请求）。
    expect(screen.getAllByText("lena@example.com").length).toBeGreaterThan(0);
    expect(screen.getByText(/个人团队会被删除/)).toBeTruthy();
  });

  beforeEach(() => reply("/invites/preview", canJoin()));

  it("deletes_current_team 为 false 时不显示“个人团队会被删除”（两句版）", async () => {
    replies["/invites/preview"] = [canJoin(false)];
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    expect(screen.queryByText(/个人团队会被删除/)).toBeNull();
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it.each([
    ["INVITE_INVALID", 404, "这个邀请链接用不了"],
    ["HAS_CUSTOMER_DATA", 409, `还不能加入“${TEAM}”`],
    ["HAS_OTHER_MEMBERS", 409, `还不能加入“${TEAM}”`],
  ])("预览 %s：显示原因页，没有“加入”按钮，令牌清除", async (code, status, title) => {
    replies["/invites/preview"] = [rejected(code, status)];
    openWithToken();
    expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "加入" })).toBeNull();
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(count("/invites/accept")).toBe(0);
    // 拒绝页显示当前账号；链接无效页不显示。
    expect(screen.queryAllByText("lena@example.com").length > 0).toBe(status === 409);
  });

  it("已经是成员：15-08，带当前账号，没有加入按钮", async () => {
    replies["/invites/preview"] = [alreadyMember];
    openWithToken();
    expect(await screen.findByRole("heading", { name: `你已经在“${TEAM}”里了` })).toBeTruthy();
    expect(screen.getAllByText("lena@example.com").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "加入" })).toBeNull();
  });

  it("核对连接不上：15-06，“再试一次”重新核对，令牌保留", async () => {
    replies["/invites/preview"] = ["network", canJoin()];
    openWithToken();
    expect(await screen.findByRole("heading", { name: "连接不上，没能核对邀请链接" })).toBeTruthy();
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(TOKEN);
    await userEvent.click(screen.getByRole("button", { name: "再试一次" }));
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    expect(count("/invites/accept")).toBe(0);
  });

  it("核对返回 429：15-06 换成“太频繁了”，按钮可以再点，不显示秒数，令牌保留", async () => {
    replies["/invites/preview"] = [rejected("RATE_LIMITED", 429), canJoin()];
    openWithToken();
    expect(await screen.findByRole("heading", { name: "太频繁了，没能核对邀请链接" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("请过一会儿再试。邀请链接还保存在这一页。");
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(TOKEN);
    const retry = screen.getByRole("button", { name: "再试一次" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);
    await userEvent.click(retry);
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    expect(count("/invites/preview")).toBe(2);
    expect(count("/invites/accept")).toBe(0);
  });

  it("核对返回 5xx：15-06 仍是“服务器暂时出错”，正文不变", async () => {
    replies["/invites/preview"] = [{ status: 503, body: null }];
    openWithToken();
    expect(
      await screen.findByRole("heading", { name: "服务器暂时出错，没能核对邀请链接" }),
    ).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toBe("邀请链接还保存在这一页。");
  });

  it("判断登录状态期间只显示“正在打开…”，不闪“正在加入团队…”", () => {
    auth.state = { session: null, loading: true, error: null } as never;
    openWithToken();
    expect(screen.getByText("正在打开…")).toBeTruthy();
    expect(screen.queryByText(/正在加入/)).toBeNull();
  });

  it("已登录但没有令牌：15-17 没有找到邀请链接，不请求任何接口", async () => {
    render(<JoinPage />);
    expect(await screen.findByRole("heading", { name: "没有找到邀请链接" })).toBeTruthy();
    expect(calls).toHaveLength(0);
  });
});

describe("点“加入”（第 9、12、15、16 条）", () => {
  beforeEach(() => reply("/invites/preview", canJoin()));

  it("只调用接受一次，连点不产生第二次请求；成功后清令牌", async () => {
    let resolve!: (r: Response) => void;
    reply("/invites/accept", new Promise<never>((r) => (resolve = r as never)));
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    const button = joinButton();
    await userEvent.click(button);
    await userEvent.click(button);
    expect(count("/invites/accept")).toBe(1);
    expect(screen.getByRole("button", { name: "正在加入" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "不加入" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: "换一个账号" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect((screen.getByRole("button", { name: /回到首页/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    await act(async () =>
      resolve(new Response(JSON.stringify((joined as { body: unknown }).body), { status: 200 })),
    );
    expect(await screen.findByRole("heading", { name: `已加入“${TEAM}”` })).toBeTruthy();
    expect(count("/invites/accept")).toBe(1);
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
  });

  it.each([
    ["INVITE_INVALID", 404, "这个邀请链接用不了"],
    ["HAS_CUSTOMER_DATA", 409, `还不能加入“${TEAM}”`],
    ["HAS_OTHER_MEMBERS", 409, `还不能加入“${TEAM}”`],
  ])("接受返回 %s：直接显示失败页，不再核对", async (code, status, title) => {
    reply("/invites/accept", rejected(code, status));
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    expect(count("/invites/preview")).toBe(1);
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
  });

  it.each([
    ["没有回应", "network" as Reply],
    ["网关 502", { status: 502, body: null } as Reply],
    ["我们接口的 500", { status: 500, body: { error: { code: "INTERNAL" } } } as Reply],
  ])("%s：不显示“没有加入”，立即自动核对；已是成员 → 加入成功", async (_, failure) => {
    reply("/invites/accept", failure);
    reply("/invites/preview", alreadyMember);
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    expect(await screen.findByRole("heading", { name: `已加入“${TEAM}”` })).toBeTruthy();
    expect(count("/invites/preview")).toBe(2);
    expect(count("/invites/accept")).toBe(1);
    expect(screen.queryByText(/没加入成功/)).toBeNull();
  });

  it("结果不明确、核对为可以加入：留在确认页，红色横幅“没加入成功，请再试一次。”，不自动重新提交", async () => {
    reply("/invites/accept", "network");
    reply("/invites/preview", canJoin());
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    expect(await screen.findByText("没加入成功，请再试一次。")).toBeTruthy();
    expect(joinButton()).toBeTruthy();
    expect(count("/invites/accept")).toBe(1);
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(TOKEN);
  });

  it("核对也失败：15-07“没能确认是否加入成功”+“重新确认”；接受已成功但回应丢失，点“不加入”后显示加入成功", async () => {
    reply("/invites/accept", "network");
    reply("/invites/preview", "network", alreadyMember);
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    expect(await screen.findByText("没能确认是否加入成功")).toBeTruthy();
    expect(screen.getByText("连接不上，请检查网络后重新确认。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新确认" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "不加入" }));
    expect(await screen.findByRole("heading", { name: `已加入“${TEAM}”` })).toBeTruthy();
    expect(count("/invites/accept")).toBe(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it("15-07 点“不加入”，核对为可以加入：回首页并显示“没有加入”提示条", async () => {
    reply("/invites/accept", "network");
    reply("/invites/preview", "network", canJoin());
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    await screen.findByText("没能确认是否加入成功");
    await userEvent.click(screen.getByRole("button", { name: "不加入" }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith("/record"));
    expect(takeFlashNotice()?.text).toBe(`没有加入“${TEAM}”。链接在有效期内还可以再打开。`);
    expect(count("/invites/accept")).toBe(1);
  });

  it("15-07“重新确认”只再核对，不重新提交", async () => {
    reply("/invites/accept", "network");
    reply("/invites/preview", "network", alreadyMember);
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    await userEvent.click(await screen.findByRole("button", { name: "重新确认" }));
    expect(await screen.findByRole("heading", { name: `已加入“${TEAM}”` })).toBeTruthy();
    expect(count("/invites/accept")).toBe(1);
  });
});

describe("不加入、回到首页（第 10、31 条）", () => {
  beforeEach(() => reply("/invites/preview", canJoin()));

  it("“不加入”：不调用接受，清令牌，回首页并显示提示条", async () => {
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(screen.getByRole("button", { name: "不加入" }));
    expect(count("/invites/accept")).toBe(0);
    expect(count("/invites/preview")).toBe(1);
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(router.push).toHaveBeenCalledWith("/record");
    expect(takeFlashNotice()?.text).toBe(`没有加入“${TEAM}”。链接在有效期内还可以再打开。`);
  });

  it("返回条“回到首页”：同“不加入”但没有提示条，不发出预览和接受请求", async () => {
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    const before = calls.length;
    await userEvent.click(screen.getByRole("button", { name: /回到首页/ }));
    expect(calls.length).toBe(before);
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBeNull();
    expect(router.push).toHaveBeenCalledWith("/record");
    expect(takeFlashNotice()).toBeNull();
  });

  it("15-07 状态下点返回条不需要先重新核对", async () => {
    reply("/invites/accept", "network");
    reply("/invites/preview", "network");
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    await screen.findByText("没能确认是否加入成功");
    const before = calls.length;
    await userEvent.click(screen.getByRole("button", { name: /回到首页/ }));
    expect(calls.length).toBe(before);
    expect(router.push).toHaveBeenCalledWith("/record");
  });
});

describe("加入中重新打开 /join（第 17 条）", () => {
  it.each([
    ["服务器已加入", alreadyMember, `你已经在“${TEAM}”里了`],
    ["服务器没加入", canJoin(), `加入“${TEAM}”？`],
  ])("%s：再次打开先核对", async (_, second, heading) => {
    reply("/invites/preview", canJoin(), second);
    reply("/invites/accept", new Promise<never>(() => undefined));
    const view = openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    view.unmount(); // 加入请求在路上时关掉或刷新页面
    forgetJoins(); // 刷新页面：模块内存（包括正在路上的加入）随页面重新加载清空
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(TOKEN);
    render(<JoinPage />);
    expect(await screen.findByRole("heading", { name: heading })).toBeTruthy();
    expect(count("/invites/accept")).toBe(1);
    expect(count("/invites/preview")).toBe(2);
  });
});

describe("注册后等待确认邮箱（第 21–27 条）", () => {
  const password = "S3cret-pass-word";
  const noSecretsStored = () => {
    const stores = [
      JSON.stringify({ ...sessionStorage }),
      JSON.stringify({ ...localStorage }),
      document.cookie,
      window.location.href,
    ];
    for (const store of stores) expect(store).not.toContain(password);
    expect(JSON.stringify({ ...localStorage })).not.toContain(TOKEN);
  };

  beforeEach(() => {
    auth.set(null);
    window.history.replaceState(null, "", `/join#t=${TOKEN}`);
    holdSignup({ email: "lena@example.com", password });
  });

  const enterCode = async (code = "482160") => {
    await userEvent.type(screen.getByLabelText("验证码"), code);
    await userEvent.click(screen.getByRole("button", { name: "下一步" }));
  };
  /** 验证通过：和真的 auth-js 一样，会话在 verifyOtp 返回之前就变了。 */
  const accepts = () =>
    supabaseAuth.verifyOtp.mockImplementation(async () => {
      auth.set(ME);
      return { data: { user: ME.user, session: ME }, error: null };
    });

  it("未登录且内存里有刚注册的邮箱和密码：显示 15-15，不显示团队名，不请求接口", () => {
    render(<JoinPage />);
    expect(screen.getByRole("heading", { name: "输入验证码" })).toBeTruthy();
    expect(screen.getAllByText("lena@example.com").length).toBeGreaterThan(0);
    expect(screen.queryByText(new RegExp(TEAM))).toBeNull();
    expect(calls).toHaveLength(0);
    noSecretsStored();
  });

  it("验证通过：先把密码设成刚填的，再清掉持有处、只预览、到确认页", async () => {
    accepts();
    let release!: () => void;
    supabaseAuth.updateUser.mockImplementation(
      () => new Promise((resolve) => (release = () => resolve({ error: null }))),
    );
    reply("/invites/preview", canJoin(false));
    render(<JoinPage />);
    await enterCode();
    expect(supabaseAuth.verifyOtp).toHaveBeenCalledWith({
      email: "lena@example.com",
      token: "482160",
      type: "signup",
    });
    await waitFor(() => expect(supabaseAuth.updateUser).toHaveBeenCalledWith({ password }));
    // 已经登录，但密码还没设完：验证码页留着，不核对邀请。
    expect(screen.getByRole("heading", { name: "输入验证码" })).toBeTruthy();
    expect(calls).toHaveLength(0);
    await act(async () => release());
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(peekSignup()).toBeNull();
    expect(count("/invites/accept")).toBe(0);
    expect(calls.every((c) => !c.url.includes(TOKEN))).toBe(true);
    noSecretsStored();
  });

  it("设密码失败（26-23）：不核对邀请；“先进入应用”接着核对", async () => {
    accepts();
    supabaseAuth.updateUser.mockResolvedValue({ error: { message: "x", status: 503 } });
    reply("/invites/preview", canJoin(false));
    render(<JoinPage />);
    await enterCode();
    expect(await screen.findByRole("heading", { name: "完成注册" })).toBeTruthy();
    expect(calls).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "先进入应用" }));
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(peekSignup()).toBeNull();
  });

  it("验证码不对（15-16）：留在这一页，持有处还在", async () => {
    supabaseAuth.verifyOtp.mockResolvedValue({
      data: { user: null, session: null },
      error: { code: "otp_expired", status: 403, message: "Token has expired or is invalid" },
    });
    render(<JoinPage />);
    await enterCode();
    expect(await screen.findByText(/^验证码不对，或者已经过期。/)).toBeTruthy();
    expect(peekSignup()).toMatchObject({ email: "lena@example.com", password });
  });

  it("“去登录”带 next=/join", async () => {
    render(<JoinPage />);
    await userEvent.click(screen.getByRole("button", { name: "去登录" }));
    expect(router.push).toHaveBeenCalledWith("/login?next=/join");
  });

  it("“邮箱填错了，改一下”：清掉持有处，回注册页并只预填邮箱", async () => {
    render(<JoinPage />);
    await userEvent.click(screen.getByRole("button", { name: "邮箱填错了，改一下" }));
    expect(peekSignup()).toBeNull();
    expect(router.push).toHaveBeenCalledWith("/register?next=/join");
    expect(takePrefillEmail()).toBe("lena@example.com");
  });

  it("另一个标签页登录（同一或别的账号）：自动进入核对和确认页，不调接受，持有处清空", async () => {
    reply("/invites/preview", canJoin(false));
    render(<JoinPage />);
    act(() => auth.set({ access_token: "jwt2", user: { id: "u-2", email: "other@example.com" } }));
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(screen.getAllByText("other@example.com").length).toBeGreaterThan(0);
    expect(peekSignup()).toBeNull();
    expect(count("/invites/accept")).toBe(0);
    expect(supabaseAuth.signInWithPassword).not.toHaveBeenCalled();
  });

  it("离开加入流程（路由离开 /join）：新页面绘制之前持有处已清空；之后回来显示 15-14（S8）", async () => {
    const guard = render(<SignupRouteGuard />);
    const view = render(<JoinPage />);
    expect(peekSignup()).not.toBeNull(); // 在 /join 上（含开发模式的重复挂载）不清
    route.pathname = "/";
    view.unmount();
    // 同步清：路径变化的那一次提交里（layout effect，绘制之前）就清掉，不等定时器。
    guard.rerender(<SignupRouteGuard />);
    expect(peekSignup()).toBeNull();
    route.pathname = "/join";
    guard.rerender(<SignupRouteGuard />);
    render(<JoinPage />);
    expect(screen.getByRole("heading", { name: "先登录，再加入团队" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "登录" }).getAttribute("href")).toBe(
      "/login?next=/join",
    );
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(TOKEN);
  });
});

describe("换一个账号（第 29 条）", () => {
  it("只退出这个浏览器，令牌保留，持有处清空，显示未登录邀请页", async () => {
    reply("/invites/preview", canJoin());
    holdSignup({ email: "x@example.com", password: "p" });
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(screen.getByRole("button", { name: "换一个账号" }));
    expect(screen.getByRole("dialog", { name: "换一个账号加入？" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "退出并换账号" }));
    expect(supabaseAuth.signOut).toHaveBeenCalledWith({ scope: "local" });
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(TOKEN);
    expect(peekSignup()).toBeNull();
    expect(await screen.findByRole("heading", { name: "先登录，再加入团队" })).toBeTruthy();
    expect(count("/invites/accept")).toBe(0);
  });
});

describe("同一个标签页里换了邀请链接（hashchange，QA D1）", () => {
  const OTHER = "T3RoZXJfaW52aXRlX3Rva2VuX2Zvcl90ZXN0X29ubHk-_cd";
  const changeHash = (value: string) =>
    act(() => {
      window.history.replaceState(null, "", `/join${value}`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
  const deferred = () => {
    let resolve!: (reply: { status: number; body?: unknown }) => void;
    const promise = new Promise<Response>((r) => {
      resolve = (reply) =>
        r(
          new Response(JSON.stringify(reply.body ?? {}), {
            status: reply.status,
            headers: { "Content-Type": "application/json" },
          }),
        );
    });
    return { promise: promise as unknown as Promise<never>, resolve };
  };

  it("“没有找到邀请链接”页上打开新链接：读新令牌、只预览、到确认页；令牌不进地址、localStorage 和请求地址", async () => {
    render(<JoinPage />);
    await screen.findByRole("heading", { name: "没有找到邀请链接" });
    reply("/invites/preview", canJoin());
    changeHash(`#t=${OTHER}`);
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(count("/invites/preview")).toBe(1);
    expect(count("/invites/accept")).toBe(0);
    expect(calls[0].body).toBe(JSON.stringify({ token: OTHER }));
    expect(calls.every((c) => !c.url.includes(OTHER))).toBe(true);
    expect(window.location.hash).toBe("");
    expect(window.location.href).not.toContain(OTHER);
    expect(JSON.stringify({ ...localStorage })).not.toContain(OTHER);
    expect(document.cookie).not.toContain(OTHER);
    // 和首次打开一样只放在本标签页 sessionStorage（登录、刷新后继续用）。
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(OTHER);
  });

  it("预览在路上时换了令牌：旧令牌的结果被丢掉，显示新令牌的页面", async () => {
    const stale = deferred();
    reply("/invites/preview", stale.promise, canJoin());
    openWithToken();
    await screen.findByText("正在核对邀请链接…");
    changeHash(`#t=${OTHER}`);
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    await act(async () => stale.resolve(rejected("INVITE_INVALID", 404) as never));
    expect(screen.queryByRole("heading", { name: "这个邀请链接用不了" })).toBeNull();
    expect(screen.getByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(OTHER);
    expect(count("/invites/accept")).toBe(0);
  });

  /*
   * D4（EA-20 第 12 条）：加入 A 的请求还在路上时同一标签页打开了 B。B 先等 A 有结果，用浮动提示条
   * 告诉用户 A 的结果，再显示 B 自己的状态；任何情况下都不经点击加入 B（架构师条件 1–4）。
   */
  async function joinAThenOpenB(acceptReply: ReturnType<typeof deferred>) {
    reply("/invites/accept", acceptReply.promise);
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    changeHash(`#t=${OTHER}`);
    // B 在等 A：还没核对 B（预览只有打开 A 时那一次），页面是“正在核对邀请链接…”。
    expect(await screen.findByText("正在核对邀请链接…")).toBeTruthy();
    expect(count("/invites/preview")).toBe(1);
  }

  it("D4 A 加入成功：先告诉用户已加入 A，再显示 B 的确认页；不自动接受 B", async () => {
    const accept = deferred();
    reply("/invites/preview", canJoin(), canJoin(false));
    await joinAThenOpenB(accept);
    await act(async () =>
      accept.resolve({ status: 200, body: { team_name: TEAM, status: "joined" } }),
    );
    expect(await screen.findByText(`你已加入“${TEAM}”。`)).toBeTruthy();
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: `已加入“${TEAM}”` })).toBeNull();
    expect(count("/invites/preview")).toBe(2);
    expect(count("/invites/accept")).toBe(1);
    expect(calls.every((c) => !(c.body ?? "").includes(OTHER) || c.url.endsWith("/preview"))).toBe(
      true,
    );
    expect(sessionStorage.getItem(PENDING_INVITE_KEY)).toBe(OTHER);
    // 条件 3：请求一结束记录就删掉；令牌只在 sessionStorage（B 的），不在 localStorage。
    const { pendingJoin } = await import("@/lib/join-in-flight");
    expect(pendingJoin(ME.user.id)).toBeNull();
    expect(localStorage.length).toBe(0);
  });

  it("D4 A 被拒绝：“没有加入“A”。”接原因，不自动消失，“知道了”关掉；B 照常核对", async () => {
    const accept = deferred();
    reply("/invites/preview", canJoin(), canJoin(false));
    await joinAThenOpenB(accept);
    await act(async () =>
      accept.resolve({
        status: 409,
        body: {
          error: { code: "HAS_OTHER_MEMBERS", message: "x", details: { team_name: TEAM } },
        },
      }),
    );
    const toast = (await screen.findByText(/没有加入“/)).closest("[role=status]")!;
    expect(toast.textContent).toContain(`没有加入“${TEAM}”。你所在的团队还有其他成员`);
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "知道了" }));
    expect(screen.queryByText(/没有加入“/)).toBeNull();
    expect(count("/invites/accept")).toBe(1);
  });

  it("D4 A 结果不明确、重新核对也失败：说“没能确认是否已加入”，不说“没加入”，给“查看团队”（条件 1）", async () => {
    const accept = deferred();
    reply("/invites/preview", canJoin(), "network", canJoin(false));
    await joinAThenOpenB(accept);
    await act(async () => accept.resolve({ status: 503 }));
    expect(await screen.findByText(`没能确认是否已加入“${TEAM}”。`)).toBeTruthy();
    expect(screen.queryByText(/没有加入“/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "查看团队" }));
    expect(router.push).toHaveBeenCalledWith("/team");
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    expect(count("/invites/accept")).toBe(1);
  });

  it("D4 A 在路上时换了账号：A 的结果不显示给另一个账号（条件 2）", async () => {
    const accept = deferred();
    reply("/invites/preview", canJoin(), canJoin(false), canJoin(false));
    await joinAThenOpenB(accept);
    act(() => auth.set({ access_token: "jwt2", user: { id: "u-2", email: "other@example.com" } }));
    expect(await screen.findByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
    await act(async () =>
      accept.resolve({ status: 200, body: { team_name: TEAM, status: "joined" } }),
    );
    await act(async () => new Promise((r) => setTimeout(r, 50)));
    expect(screen.queryByText(`你已加入“${TEAM}”。`)).toBeNull();
    expect(count("/invites/accept")).toBe(1);
  });

  it("片段为空、取不到令牌或还是同一个令牌：不发请求，页面不变", async () => {
    reply("/invites/preview", canJoin());
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    changeHash("#");
    changeHash("#t=");
    changeHash(`#t=${TOKEN}`);
    expect(count("/invites/preview")).toBe(1);
    expect(window.location.hash).toBe("");
    expect(screen.getByRole("heading", { name: `加入“${TEAM}”？` })).toBeTruthy();
  });

  it("卸载后不再监听", async () => {
    const view = render(<JoinPage />);
    await screen.findByRole("heading", { name: "没有找到邀请链接" });
    view.unmount();
    changeHash(`#t=${OTHER}`);
    expect(calls).toHaveLength(0);
  });
});

/*
 * QA EA-QA-19 F1 和架构师 2026-12-23 的结果表：加入结果不明确之后，预览说不了话（例如管理员刚生成了
 * 新链接，旧令牌失效）时按“加入前后团队 id 是否变了”判断；不按团队名比较；读取失败说“没能确认”。
 */
describe("加入结果不明确后按团队 id 判断（F1）", () => {
  const OLD = { status: 200, body: { id: "team-old", name: TEAM } }; // 自己原来的团队，名字和 A 一样
  const NEW = { status: 200, body: { id: "team-a", name: TEAM } };
  const invalid = rejected("INVITE_INVALID", 404);

  async function joinWithLostResponse(acceptReply: Reply) {
    reply("/invites/accept", acceptReply);
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await waitFor(() => expect(count("/team")).toBe(1)); // 确认页出现时记下加入前的团队
    await userEvent.click(joinButton());
  }

  it("接受在服务器上成功、回应丢失、链接已被重新生成：团队 id 变了 → 已加入", async () => {
    reply("/invites/preview", canJoin(false), invalid);
    reply("/team", OLD, NEW);
    await joinWithLostResponse({ status: 502 });
    expect(await screen.findByRole("heading", { name: `已加入“${TEAM}”` })).toBeTruthy();
    expect(screen.queryByText(/没有加入|这个邀请链接用不了/)).toBeNull();
    expect(count("/invites/accept")).toBe(1);
  });

  it("接受没到服务器、链接已被重新生成：团队 id 没变 → 没加入（按预览显示链接用不了）", async () => {
    reply("/invites/preview", canJoin(false), invalid);
    reply("/team", OLD, OLD);
    await joinWithLostResponse("network");
    expect(await screen.findByRole("heading", { name: "这个邀请链接用不了" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /已加入/ })).toBeNull();
  });

  it("自己的团队和 A 同名、没加入：不会因为名字相同说“已加入”", async () => {
    reply("/invites/preview", canJoin(false), invalid);
    reply("/team", OLD, { status: 200, body: { id: "team-old", name: TEAM } });
    await joinWithLostResponse({ status: 504 });
    expect(await screen.findByRole("heading", { name: "这个邀请链接用不了" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /已加入/ })).toBeNull();
  });

  it("团队也读不到：没能确认（15-07），不说没加入", async () => {
    reply("/invites/preview", canJoin(false), invalid);
    reply("/team", OLD, "network");
    await joinWithLostResponse({ status: 502 });
    expect(await screen.findByText("没能确认是否加入成功")).toBeTruthy();
    expect(screen.queryByText(/没有加入“|没加入成功/)).toBeNull();
    expect(screen.getByRole("button", { name: "重新确认" })).toBeTruthy();
  });

  it("新的预览说得清时以预览为准：可以加入 → 没加入（同时读到的团队变了也不用）", async () => {
    reply("/invites/preview", canJoin(false), canJoin(false));
    // 预览和团队读取同时发；预览说得清时不看团队读取的结果。
    reply("/team", OLD, NEW);
    await joinWithLostResponse({ status: 502 });
    expect(await screen.findByText("没加入成功，请再试一次。")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: /已加入/ })).toBeNull();
  });

  it("确认页的团队读取还没回来就点了“加入”：接受不等它；之后回来的读取不算“加入之前”→ 没能确认（架构师规则）", async () => {
    let releaseRead!: () => void;
    const lateRead = new Promise<Response>((r) => {
      // 读取在接受落地之后才回来，读到的已经是加入后的团队 A。
      releaseRead = () =>
        r(
          new Response(JSON.stringify(NEW.body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
    });
    reply("/invites/preview", canJoin(false), invalid);
    reply("/team", lateRead as unknown as Promise<never>, NEW);
    reply("/invites/accept", { status: 502 });
    openWithToken();
    await screen.findByRole("heading", { name: `加入“${TEAM}”？` });
    await userEvent.click(joinButton());
    // 接受已经发出，没有等那次团队读取。
    await waitFor(() => expect(count("/invites/accept")).toBe(1));
    await act(async () => releaseRead());
    expect(await screen.findByText("没能确认是否加入成功")).toBeTruthy();
    expect(screen.queryByText(/没有加入“|这个邀请链接用不了/)).toBeNull();
    expect(screen.queryByRole("heading", { name: /已加入/ })).toBeNull();
  });

  it("D4：A 的回应丢失时打开了 B，链接已被重新生成：提示条说“你已加入 A”", async () => {
    const OTHER = "T3RoZXJfaW52aXRlX3Rva2VuX2Zvcl90ZXN0X29ubHk-_cd";
    let release!: () => void;
    const lost = new Promise<Response>((r) => {
      release = () => r(new Response("{}", { status: 502 }));
    });
    reply("/invites/preview", canJoin(false), invalid, {
      status: 409,
      body: {
        error: { code: "HAS_OTHER_MEMBERS", message: "x", details: { team_name: "B 团队" } },
      },
    });
    reply("/team", OLD, NEW);
    await joinWithLostResponse(lost as unknown as Promise<never>);
    act(() => {
      window.history.replaceState(null, "", `/join#t=${OTHER}`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    await act(async () => release());
    expect(await screen.findByText(`你已加入“${TEAM}”。`)).toBeTruthy();
    expect(screen.queryByText(/没有加入“/)).toBeNull();
    expect(count("/invites/accept")).toBe(1);
  });
});

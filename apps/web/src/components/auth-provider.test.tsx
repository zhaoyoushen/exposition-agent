import { act, cleanup, render } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * 登录状态这一层（EA-M1A-04，ADR 0020）。auth-js 是真的，只有网络（fetch）是替身：什么时候删掉登录、
 * 发什么事件都由它自己决定。每条用例重新加载模块，客户端和模块变量都是新的。
 */
const KEY = "ea-auth-session";
const NOW = Date.parse("2026-03-12T09:00:00Z");
type Answer = { status: number; body: unknown } | "down" | "hang";
let token: Answer;
let logout: Answer;
let sent: string[];

const session = (user: string, expiresAt: number, refresh = "r1") => {
  const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  return {
    access_token: `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: user, exp: expiresAt / 1000 })}.sig`,
    refresh_token: refresh,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: expiresAt / 1000,
    user: { id: user, aud: "authenticated", email: `${user}@example.test` },
  };
};
const REFUSED: Answer = { status: 400, body: { code: 400, error_code: "refresh_token_not_found" } };
const store = (user: string, expiresAt: number) =>
  localStorage.setItem(KEY, JSON.stringify(session(user, expiresAt)));
const expired = () => store("user-1", NOW - 60_000);
const valid = () => store("user-1", NOW + 3600_000);

type Shown = {
  loading: boolean;
  error: string | null;
  session: { user: { id: string } } | null;
  localUserId: string | null;
  refusedUserId: string | null;
};
let shown: Shown;
let history: string[];
const text = ({ loading, error, session: s, localUserId, refusedUserId }: Shown) =>
  [
    loading && "读取中",
    error,
    s && `登录 ${s.user.id}`,
    localUserId && `本机 ${localUserId}`,
    refusedUserId && `被拒绝 ${refusedUserId}`,
  ]
    .filter(Boolean)
    .join("，") || "没有登录";

async function open({ strict = false } = {}) {
  vi.resetModules();
  const { AuthProvider, useAuth } = await import("./auth-provider");
  function Probe() {
    shown = useAuth() as Shown;
    if (history.at(-1) !== text(shown)) history.push(text(shown));
    return null;
  }
  const page = (
    <AuthProvider>
      <Probe />
    </AuthProvider>
  );
  const view = render(strict ? <StrictMode>{page}</StrictMode> : page);
  await pass(0);
  return view;
}
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const now = () => text(shown);

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54399");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
  vi.useFakeTimers({ now: NOW });
  token = "down";
  logout = { status: 204, body: null };
  sent = [];
  history = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = String(input);
    sent.push(url.replace(/.*\/auth\/v1\//, ""));
    const answer = url.includes("/logout") ? logout : token;
    if (answer === "hang")
      return new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new DOMException("", "AbortError"))),
      );
    if (answer === "down") return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(
      new Response(answer.body === null ? null : JSON.stringify(answer.body), {
        status: answer.status,
      }),
    );
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
});

describe("打开时令牌已过期", () => {
  it("明知离线：马上进入本机账号，不等 3 秒", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expired();
    await open();
    expect(now()).toBe("本机 user-1");
  });

  it.each([["断开", "down"] as const, ["挂住", "hang"] as const])(
    "连接%s：最多 3 秒进入本机账号；恢复后在原地变成正常登录，中间不出现“没有登录”",
    async (_name, answer) => {
      token = answer;
      expired();
      await open();
      await pass(2_900);
      expect(now()).toBe("读取中");
      await pass(100);
      expect(now()).toBe("本机 user-1");
      await pass(60_000); // auth-js 已经放弃过、发过“没有登录”的 INITIAL_SESSION
      expect(now()).toBe("本机 user-1");
      expect(localStorage.getItem(KEY)).not.toBeNull();
      token = { status: 200, body: session("user-1", NOW + 7200_000, "r2") };
      await pass(91_000);
      expect(now()).toBe("登录 user-1");
      expect(history).toEqual(["读取中", "本机 user-1", "登录 user-1"]);
    },
  );

  it.each([500, 502, 503, 403])("认证服务回 %i（不是它自己的拒绝）：登录留着", async (status) => {
    token = { status, body: "<html></html>" };
    expired();
    await open();
    await pass(60_000);
    expect(now()).toBe("本机 user-1");
  });

  it("3 秒内换到新登录：不经过本机账号", async () => {
    token = { status: 200, body: session("user-1", NOW + 7200_000, "r2") };
    expired();
    await open();
    await pass(5_000);
    expect(history).toEqual(["读取中", "登录 user-1"]);
  });

  it("马上被明确拒绝：没有登录，登录页要写“登录已过期”；不报“会话恢复失败”", async () => {
    token = REFUSED;
    expired();
    await open();
    await pass(5_000);
    expect(shown.session ?? shown.localUserId ?? shown.error).toBeNull();
    expect(shown.loading).toBe(false);
    expect(sessionStorage.getItem("auth_expired")).toBe("1");
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("本机账号状态下才被拒绝：记下是谁，由外壳决定留不留这一页", async () => {
    expired();
    await open();
    await pass(3_000);
    token = REFUSED;
    await pass(91_000);
    expect(now()).toBe("被拒绝 user-1");
    expect(sessionStorage.getItem("auth_expired")).toBe("1");
  });

  it("StrictMode：只进入一次，卸载后没有剩下的定时器", async () => {
    expired();
    const view = await open({ strict: true });
    await pass(3_000);
    expect(history).toEqual(["读取中", "本机 user-1"]);
    view.unmount();
    const before = history.length;
    await pass(10_000);
    expect(history).toHaveLength(before);
  });
});

it("没有登录、令牌没过期：和以前一样，不等", async () => {
  await open();
  expect(now()).toBe("没有登录");
  cleanup();
  valid();
  await open();
  expect(now()).toBe("登录 user-1");
});

describe("页面开着时被明确拒绝", () => {
  const api401 = () => act(async () => void window.dispatchEvent(new Event("auth-expired")));
  const blocked = async () => (await import("@/lib/login-refusal")).loginRefused();

  it("业务接口 401：退出完成之前就不再发业务请求；完成后没有登录，记下是谁", async () => {
    logout = "hang";
    valid();
    await open();
    await api401();
    expect(await blocked()).toBe(true);
    expect(now()).toBe("登录 user-1，被拒绝 user-1");
    await pass(5_000);
    expect(now()).toBe("被拒绝 user-1");
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(sessionStorage.getItem("auth_expired")).toBe("1");
  });

  it("业务接口 401、这时又换不了新登录：存储里的登录也删掉，不会在登录页被送回来", async () => {
    valid();
    await open();
    vi.setSystemTime(NOW + 3590_000);
    await api401();
    await pass(40_000);
    expect(now()).toBe("被拒绝 user-1");
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("换新登录被拒绝（会话被收回、密码改了、账号删了）：没有登录，记下是谁", async () => {
    store("user-1", NOW + 120_000);
    await open();
    token = REFUSED;
    await pass(200_000);
    expect(now()).toBe("被拒绝 user-1");
    expect(await blocked()).toBe(true);
    expect(history).toEqual(["读取中", "登录 user-1", "被拒绝 user-1"]);
  });

  it("别的标签页退出或被拒绝（收到广播）：不算本页被拒绝，立即离开", async () => {
    valid();
    await open();
    await act(async () => {
      const { getSupabase } = await import("@/lib/supabase");
      // 广播到达时 auth-js 就是这样通知订阅者的；这一页自己什么拒绝都没收到。
      await getSupabase().auth.signOut({ scope: "local" });
    });
    expect(now()).toBe("没有登录");
    expect(await blocked()).toBe(false);
    expect(sessionStorage.getItem("auth_expired")).toBeNull();
  });

  const storedElsewhere = (value: object | null) =>
    act(async () => {
      if (value) localStorage.setItem(KEY, JSON.stringify(value));
      else localStorage.removeItem(KEY);
      window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    });

  it("被拒绝以后，别的标签页登录了另一个账号：立即换成那个账号", async () => {
    valid();
    await open();
    await api401();
    await pass(0);
    expect(now()).toBe("被拒绝 user-1");
    await storedElsewhere(session("user-2", NOW + 3600_000));
    await pass(0);
    expect(now()).toBe("登录 user-2");
    expect(history.slice(-2)).toEqual(["读取中", "登录 user-2"]);
    expect(await blocked()).toBe(false);
  });

  it("退出请求还没回来（最多 5 秒）时，别的标签页登录了另一个账号：立即离开，不等退出完成", async () => {
    logout = "hang";
    valid();
    await open();
    await api401();
    expect(now()).toBe("登录 user-1，被拒绝 user-1");
    await storedElsewhere(session("user-2", NOW + 3600_000));
    expect(now()).toBe("读取中"); // 上一个人的页面已经不在了
    await pass(5_000);
    // auth-js 收尾时把刚存的那份也删了（main 上也这样），所以这里是没有登录，不是 user-2。
    expect(now()).toBe("没有登录");
  });

  it("退出完成时存储里是另一个账号（没收到通知）：不留在原来的页面，换成那个账号", async () => {
    valid();
    await open();
    vi.setSystemTime(NOW + 3590_000);
    await api401();
    localStorage.setItem(KEY, JSON.stringify(session("user-2", NOW + 7200_000)));
    await pass(40_000);
    expect(now()).toBe("登录 user-2");
    expect(history).not.toContain("被拒绝 user-1");
    expect(await blocked()).toBe(false);
  });

  it("被拒绝以后，同一个人在别的标签页重新登录：在原地恢复", async () => {
    valid();
    await open();
    await api401();
    await pass(0);
    await storedElsewhere(session("user-1", NOW + 3600_000, "r9"));
    await pass(0);
    expect(history.slice(-2)).toEqual(["被拒绝 user-1", "登录 user-1"]);
  });

  it("本机账号状态下，别的标签页退出了：立即离开，不算被拒绝", async () => {
    expired();
    await open();
    await pass(3_000);
    await storedElsewhere(null);
    expect(now()).toBe("没有登录");
    expect(sessionStorage.getItem("auth_expired")).toBeNull();
  });
});

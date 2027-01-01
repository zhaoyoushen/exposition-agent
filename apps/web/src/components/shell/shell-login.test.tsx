import "fake-indexeddb/auto";
import { act, cleanup, render, screen } from "@testing-library/react";
import { useEffect, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { deleteMeta, setMeta } from "@/lib/local-queue/store";
import {
  discardUnsaved,
  forgetUnsaved,
  getUnsaved,
  holdUnsaved,
  useKeepPage,
} from "@/lib/local-queue/unsaved-capture";
import { shellSnapshotKey } from "@/lib/sign-out";
import { stayOnBack } from "../ui/use-stay-on-back";

/*
 * 外壳和登录状态（EA-M1A-04，ADR 0020）：本机账号用手机上的副本打开，登录恢复后在原地换成真的；
 * 登录被明确拒绝时，正在用的页面先留着。登录状态和接口是替身，外壳和“正在用”的计数是真的。
 */
const USER = "user-1";
type Auth = {
  session: { user: { id: string; email: string }; access_token: string } | null;
  loading: boolean;
  error: string | null;
  localUserId: string | null;
  refusedUserId: string | null;
};
const OUT: Auth = {
  session: null,
  loading: false,
  error: null,
  localUserId: null,
  refusedUserId: null,
};
const signedInAs = (id: string, token = "t1"): Auth => ({
  ...OUT,
  session: { user: { id, email: `${id}@example.test` }, access_token: token },
});
const auth = { state: OUT, listeners: new Set<() => void>() };
const become = (state: Partial<Auth>) =>
  act(async () => {
    auth.state = { ...OUT, ...state };
    for (const listener of auth.listeners) listener();
  });
vi.mock("../auth-provider", () => ({
  useAuth: () =>
    useSyncExternalStore(
      (listener) => {
        auth.listeners.add(listener);
        return () => void auth.listeners.delete(listener);
      },
      () => auth.state,
    ),
}));
const router = { replace: vi.fn(), push: vi.fn() };
const route = { pathname: "/record" };
vi.mock("next/navigation", () => ({
  usePathname: () => route.pathname,
  useRouter: () => router,
}));
const queueProps = vi.fn();
vi.mock("../device/device-queue", () => ({
  forgetDeviceSession: () => undefined,
  DeviceQueueProvider: ({ children, ...props }: { children: React.ReactNode }) => {
    queueProps(props);
    return children;
  },
}));
vi.mock("../record/unsaved-capture-host", () => ({ UnsavedCaptureHost: () => null }));
const api = vi.fn<(path: string) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string) => api(path),
}));
const { AppShellRoot, useShell } = await import("./shell-provider");

const fair = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Berlin",
  start_date: "2026-01-01",
});
const SPRING = fair("fair-1", "春季展");
const AUTUMN = fair("fair-2", "秋季展");
const me = (user = USER) => ({
  user_id: user,
  display_name: "王小雨",
  role: "member",
  membership_epoch: "epoch-1",
  team: { id: "team-1", name: "展位团队", company_name: "", can_edit: false },
});
const UNREACHABLE = new ApiError("x", 0, undefined, "SESSION_UNREACHABLE");
let failure: unknown = null;
let mounts = 0;
/** 点“重新读取”。 */
let tapReload = () => {};
const use = { active: false, set: (value: boolean) => void value };

function Page() {
  const { status, current, offline, email, refused, goLogin, reload } = useShell();
  const active = useSyncExternalStore(
    (listener) => {
      use.set = (value) => {
        use.active = value;
        listener();
      };
      return () => undefined;
    },
    () => use.active,
  );
  useKeepPage(active);
  useEffect(() => void (tapReload = reload), [reload]);
  useEffect(() => void (mounts += 1), []);
  return (
    <button onClick={goLogin}>
      {[status, current?.name ?? "-", offline && "副本", email, refused && "被拒绝"]
        .filter(Boolean)
        .join(" ")}
    </button>
  );
}
const shown = () =>
  screen.queryByRole("button")?.textContent ?? screen.getByRole("status").textContent;
const keep = (value: boolean) => act(async () => use.set(value));
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function open(state: Partial<Auth>) {
  auth.state = { ...OUT, ...state };
  render(
    <AppShellRoot>
      <Page />
    </AppShellRoot>,
  );
  await vi.waitFor(() => expect(shown()).not.toMatch(/^loading/));
}
const snapshot = (user = USER) =>
  setMeta(shellSnapshotKey(USER), {
    me: me(user),
    exhibitions: [SPRING, AUTUMN],
    currentId: AUTUMN.id,
  });

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  localStorage.setItem(
    "ea-auth-session",
    JSON.stringify({ user: { id: USER, email: "user-1@example.test" } }),
  );
  await deleteMeta([shellSnapshotKey(USER)]);
  mounts = 0;
  use.active = false;
  route.pathname = "/record";
  router.replace.mockClear();
  queueProps.mockClear();
  failure = null;
  api.mockReset();
  api.mockImplementation(async (path) => {
    if (failure) throw failure;
    if (path === "/me") return me();
    if (path === "/profile") return { last_exhibition_id: SPRING.id };
    return { items: [SPRING, AUTUMN], next_offset: null };
  });
});
afterEach(() => {
  cleanup();
  forgetUnsaved();
  localStorage.clear();
  vi.useRealTimers();
});

describe("本机账号", () => {
  it("直接用手机上的副本打开，不先等 /me；登录恢复后马上换成真的，不重新挂载、当前展会不变", async () => {
    await snapshot();
    failure = UNREACHABLE;
    await open({ localUserId: USER });
    expect(shown()).toBe("ready 秋季展 副本 user-1@example.test");
    expect(api.mock.calls.filter(([path]) => path === "/me")).toEqual([]);
    expect(queueProps.mock.lastCall![0]).toMatchObject({
      base: { userId: USER },
      fromSnapshot: true,
      loginStamp: null,
    });
    failure = null;
    await become(signedInAs(USER));
    await pass(100); // 不等退避（5 秒）
    expect(shown()).toBe("ready 秋季展 user-1@example.test");
    expect(queueProps.mock.lastCall![0]).toMatchObject({
      fromSnapshot: false,
      loginStamp: "t1",
    });
    expect(mounts).toBe(1);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("手机上没有副本：现有的出错页；登录恢复后自己读到", async () => {
    failure = UNREACHABLE;
    await open({ localUserId: USER });
    expect(shown()).toMatch(/^error -/);
    failure = null;
    await become(signedInAs(USER));
    await pass(100);
    expect(shown()).toMatch(/^ready 春季展/);
  });

  // 第一次还没读完时登录恢复，接着 `/me` 又失败（架构师审 PR #90）：不能一直停在“正在读取”。
  it.each([
    ["断网", new ApiError("x", 0, undefined, "NETWORK")],
    ["503", new ApiError("x", 503)],
  ])(
    "副本还没读完时登录恢复，接着读 /me 失败（%s）：服务器好了以后自己读到",
    async (_how, down) => {
      await snapshot();
      failure = down;
      auth.state = { ...OUT, localUserId: USER };
      render(
        <AppShellRoot>
          <Page />
        </AppShellRoot>,
      );
      expect(shown()).toMatch(/^loading/);
      await become(signedInAs(USER));
      await vi.waitFor(() => expect(shown()).not.toMatch(/^loading/));
      failure = null;
      await pass(6_000); // 第一次退避是 5 秒
      expect(shown()).toMatch(/^ready .*展 user-1@example.test$/);
    },
  );

  it("没有副本、点“重新读取”等结果时登录恢复，接着又失败：回到出错页，服务器好了以后自己读到", async () => {
    failure = UNREACHABLE;
    await open({ localUserId: USER });
    expect(shown()).toMatch(/^error -/);
    // 外壳同时读 /me、/profile、/exhibitions：三个都挂住，只挂一个时另外两个会让它马上失败。
    const hung: ((error: unknown) => void)[] = [];
    for (let i = 0; i < 3; i += 1)
      api.mockImplementationOnce(() => new Promise((_resolve, reject) => void hung.push(reject)));
    await act(async () => tapReload());
    expect(hung).toHaveLength(3);
    expect(shown()).toMatch(/^loading/);
    failure = new ApiError("x", 0, undefined, "TIMEOUT");
    await become(signedInAs(USER));
    await act(async () => hung.forEach((reject) => reject(UNREACHABLE)));
    await vi.waitFor(() => expect(shown()).toMatch(/^error -/));
    failure = null;
    await pass(6_000);
    expect(shown()).toMatch(/^ready 春季展 user-1@example.test$/);
  });

  it("副本里是别人的资料：不用", async () => {
    await snapshot("user-2");
    failure = UNREACHABLE;
    await open({ localUserId: USER });
    expect(shown()).toMatch(/^error -/);
  });
});

it("等登录恢复时写“正在打开…”", () => {
  auth.state = { ...OUT, loading: true };
  render(<AppShellRoot>{null}</AppShellRoot>);
  expect(screen.getByRole("status").textContent).toBe("正在打开…");
});

describe("登录被明确拒绝", () => {
  const LOGIN = [["/login?next=%2Frecord"]];

  it("没在用：直接去登录页", async () => {
    await open(signedInAs(USER));
    await become({ refusedUserId: USER });
    expect(router.replace.mock.calls).toEqual(LOGIN);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("没在用、退出请求还没回来：页面马上收起，不会看到“你的修改还在”；退出完成后去登录页", async () => {
    await open(signedInAs(USER));
    await become({ ...signedInAs(USER), refusedUserId: USER });
    expect(screen.queryByRole("button")).toBeNull();
    expect(shown()).toBe("正在前往登录页面…");
    expect(router.replace).not.toHaveBeenCalled();
    await become({ refusedUserId: USER });
    expect(router.replace.mock.calls).toEqual(LOGIN);
  });

  it("正在打字：留在原处、不重新挂载；用完就去登录页", async () => {
    await open(signedInAs(USER));
    await keep(true);
    await become({ ...signedInAs(USER), refusedUserId: USER });
    await become({ refusedUserId: USER });
    expect(shown()).toBe("ready 春季展 user-1@example.test 被拒绝");
    expect(mounts).toBe(1);
    expect(router.replace).not.toHaveBeenCalled();
    await keep(false);
    expect(router.replace.mock.calls).toEqual(LOGIN);
  });

  it("没存进手机的内容也算正在用；放弃以后去登录页", async () => {
    await open(signedInAs(USER));
    await act(async () =>
      holdUnsaved({
        kind: "text",
        typed: "Marco",
        replaceItemId: null,
        path: "/record",
        context: { ownerUserId: USER } as never,
      }),
    );
    await become({ refusedUserId: USER });
    expect(shown()).toContain("被拒绝");
    expect(router.replace).not.toHaveBeenCalled();
    await act(async () => discardUnsaved(getUnsaved()[0]));
    expect(router.replace.mock.calls).toEqual(LOGIN);
  });

  it("点“去登录”：退出还没完成时先等，完成后去登录页，登录后回到原来的页面", async () => {
    route.pathname = "/me/company";
    await open(signedInAs(USER));
    await keep(true);
    await become({ ...signedInAs(USER), refusedUserId: USER });
    await act(async () => screen.getByRole("button").click());
    expect(screen.queryByRole("button")).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    await become({ refusedUserId: USER });
    expect(router.replace.mock.calls).toEqual([["/login?next=%2Fme%2Fcompany"]]);
  });

  it("用别的方式离开那一页：也去登录页，登录后仍回到原来的页面", async () => {
    route.pathname = "/me/company";
    await open(signedInAs(USER));
    await keep(true);
    await become({ refusedUserId: USER });
    route.pathname = "/me";
    await keep(false);
    expect(router.replace.mock.lastCall).toEqual(["/login?next=%2Fme%2Fcompany"]);
  });

  it("别的标签页的退出（没有“被拒绝”）：正在打字也立即离开", async () => {
    await open(signedInAs(USER));
    await keep(true);
    await become({});
    expect(screen.queryByRole("button")).toBeNull();
    expect(router.replace.mock.calls).toEqual(LOGIN);
  });

  it("换成另一个账号登录：上一个人的页面整个重建", async () => {
    await open(signedInAs(USER));
    await keep(true);
    await become({ refusedUserId: USER });
    await become(signedInAs("user-2"));
    await vi.waitFor(() => expect(shown()).toMatch(/^ready .*user-2@/));
    expect(mounts).toBe(2);
  });

  it("同一个人重新登录：在原地恢复，不重新挂载", async () => {
    await open(signedInAs(USER));
    await keep(true);
    await become({ refusedUserId: USER });
    await become(signedInAs(USER, "t2"));
    expect(shown()).toBe("ready 春季展 user-1@example.test");
    expect(mounts).toBe(1);
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe("去登录页时，放开“留在这一页”的后退撞上来（Designer 必须改 1、QA D-2）", () => {
  it("后退还没到：先等它，到了再去，只去一次", async () => {
    await open(signedInAs(USER));
    // 后退什么时候到由用例决定。
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    stayOnBack()();
    expect(back).toHaveBeenCalledTimes(1);
    back.mockRestore();
    await become({ refusedUserId: USER });
    expect(router.replace).not.toHaveBeenCalled();
    await act(async () => void window.dispatchEvent(new PopStateEvent("popstate")));
    expect(router.replace).toHaveBeenCalledTimes(1);
    expect(router.replace).toHaveBeenCalledWith("/login?next=%2Frecord");
  });

  it("已经去了、晚到的后退又把网址带回来：再去一次", async () => {
    await open(signedInAs(USER));
    await become({ refusedUserId: USER });
    expect(router.replace).toHaveBeenCalledTimes(1);
    await act(async () => void window.dispatchEvent(new PopStateEvent("popstate")));
    expect(router.replace).toHaveBeenCalledTimes(2);
    expect(router.replace).toHaveBeenLastCalledWith("/login?next=%2Frecord");
  });
});

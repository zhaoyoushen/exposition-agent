import "fake-indexeddb/auto";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { useEffect, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { exhibitionToday, type Exhibition } from "@/lib/exhibition-context";
import { deleteMeta, getMeta, setMeta } from "@/lib/local-queue/store";
import {
  discardUnsaved,
  forgetUnsaved,
  getUnsaved,
  holdUnsaved,
  useCustomerOpen,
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
const api = vi.fn<(path: string, options?: RequestInit) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string, options?: RequestInit) => api(path, options),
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
/** 切换当前展会。 */
let switchTo: (id: string) => Promise<boolean> = async () => false;
/** 在展会设置里保存。 */
let saveSettings: (row: Exhibition) => void = () => undefined;
const use = { active: false, set: (value: boolean) => void value };

function Page() {
  const {
    status,
    current,
    offline,
    email,
    refused,
    goLogin,
    reload,
    switchExhibition,
    upsertExhibition,
  } = useShell();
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
  useEffect(() => void (switchTo = switchExhibition), [switchExhibition]);
  useEffect(() => void (saveSettings = upsertExhibition), [upsertExhibition]);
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

/*
 * PO 2027-01-01（QA D-3）：重新打开时，显示的、存进去的都是这个人在这台手机上最后选的展会，不管登录有没有
 * 过期、网络怎样；登录恢复后也不跳到别的展会。
 */
describe("切换展会以后关掉，再打开", () => {
  const OFFLINE = new ApiError("x", 0, undefined, "NETWORK");
  const PARIS = fair("fair-9", "巴黎展"); // 不在外壳读到的第一页里
  /** 服务器记的“最近打开”。 */
  let last = SPRING.id;
  const savesInto = () => queueProps.mock.lastCall![0].base.exhibition.id as string;
  const foreground = () =>
    act(async () => void document.dispatchEvent(new Event("visibilitychange")));

  beforeEach(() => {
    last = SPRING.id;
    api.mockImplementation(async (path, options) => {
      if (failure) throw failure;
      if (path === "/me") return me();
      if (path === "/profile") {
        if (options?.body) last = JSON.parse(String(options.body)).last_exhibition_id;
        return { last_exhibition_id: last };
      }
      if (path === `/exhibitions/${PARIS.id}`) return PARIS;
      return { items: [SPRING, AUTUMN], next_offset: null };
    });
  });

  /** 正常打开（春季展），切换，马上断网、关掉。 */
  async function switchAndClose(id = AUTUMN.id) {
    await open(signedInAs(USER));
    expect(shown()).toMatch(/^ready 春季展/);
    await act(async () => void expect(await switchTo(id)).toBe(true));
    failure = OFFLINE;
    cleanup();
  }

  /** 登录恢复、网络恢复，别的手机这时选了春季展；再切走、切回来。 */
  async function recover() {
    last = SPRING.id;
    failure = null;
    await become(signedInAs(USER, "t2"));
    await pass(6_000); // 登录本来就在时等第一次退避（5 秒）
    await foreground();
    await pass(100);
  }

  it.each([
    ["令牌过期、换新的很慢", UNREACHABLE, { localUserId: USER }],
    ["令牌过期、没有网络", OFFLINE, { localUserId: USER }],
    ["令牌没过期、没有网络", OFFLINE, signedInAs(USER)],
  ])("%s：还是切换后的展会，登录恢复后也不变", async (_how, down, state) => {
    await switchAndClose();
    failure = down;
    await open(state);
    expect(shown()).toBe("ready 秋季展 副本 user-1@example.test");
    expect(savesInto()).toBe(AUTUMN.id);
    await recover();
    expect(shown()).toBe("ready 秋季展 user-1@example.test");
    expect(savesInto()).toBe(AUTUMN.id);
  });

  /** 开着旧的那一页（春季展）时，另一个标签页切换了展会：改了服务器和副本，这一页不知道。 */
  async function otherTabSwitches(row: ReturnType<typeof fair>) {
    const key = shellSnapshotKey(USER);
    const saved = (await getMeta<{ exhibitions: unknown[] }>(key))!;
    await setMeta(key, {
      ...saved,
      exhibitions: [...saved.exhibitions.filter((item) => item !== row), row],
      currentId: row.id,
    });
    last = row.id;
  }

  it.each([
    ["换新的很慢", UNREACHABLE, AUTUMN],
    ["没有网络", OFFLINE, AUTUMN],
    ["换新的很慢，切到的不在第一页里", UNREACHABLE, PARIS],
  ])("两个标签页，旧的那页回到前台：副本里仍是另一页切换后的（%s）", async (_how, down, row) => {
    await open(signedInAs(USER));
    await pass(100);
    await otherTabSwitches(row);
    await foreground();
    await pass(100);
    await foreground(); // 来回几次也一样
    await pass(100);
    expect(shown()).toMatch(/^ready 春季展/); // 旧的那页自己不换
    cleanup();
    failure = down;
    await open({ localUserId: USER });
    expect(savesInto()).toBe(row.id);
    failure = null;
    await become(signedInAs(USER, "t2"));
    await pass(6_000);
    await foreground();
    expect(savesInto()).toBe(row.id);
  });

  it("两个标签页：旧的那页回到前台，展会资料照样更新；它自己切换以后以它为准", async () => {
    let autumn: unknown = AUTUMN;
    const before = api.getMockImplementation()!;
    api.mockImplementation(async (path, options) =>
      path.startsWith("/exhibitions?")
        ? { items: [SPRING, autumn], next_offset: null }
        : before(path, options),
    );
    await open(signedInAs(USER));
    await pass(100);
    await otherTabSwitches(AUTUMN);
    autumn = { ...AUTUMN, end_date: "2026-01-09" };
    await foreground();
    await pass(100);
    const key = shellSnapshotKey(USER);
    expect(await getMeta(key)).toMatchObject({
      exhibitions: [SPRING, autumn],
      currentId: AUTUMN.id,
    });
    await act(async () => void expect(await switchTo(PARIS.id)).toBe(true));
    await foreground();
    await pass(100);
    expect(await getMeta(key)).toMatchObject({ currentId: PARIS.id });
  });

  it("第一次没写进手机：回到前台时补上副本", async () => {
    await open(signedInAs(USER));
    await pass(100);
    await deleteMeta([shellSnapshotKey(USER)]);
    await foreground();
    await pass(100);
    expect(await getMeta(shellSnapshotKey(USER))).toMatchObject({ currentId: SPRING.id });
  });

  it("切到不在第一页里的展会：副本里也有它的资料", async () => {
    await switchAndClose(PARIS.id);
    await open({ localUserId: USER });
    expect(shown()).toBe("ready 巴黎展 副本 user-1@example.test");
    expect(savesInto()).toBe(PARIS.id);
  });

  it("切换的同时，同步读到了新的数据去向：两样都记下", async () => {
    await open(signedInAs(USER));
    const flow = { transcription: { recipient: "own_server", name: "新的" } };
    await act(async () => {
      const switched = switchTo(AUTUMN.id);
      for (let i = 0; i < 8; i += 1) {
        queueProps.mock.lastCall![0].onDataFlow({ ...flow, turn: i });
        await Promise.resolve();
      }
      await switched;
    });
    await pass(50);
    failure = OFFLINE;
    cleanup();
    await open({ localUserId: USER });
    expect(shown()).toMatch(/^ready 秋季展 副本/);
    expect(await getMeta(shellSnapshotKey(USER))).toMatchObject({
      currentId: AUTUMN.id,
      me: { data_flow: { ...flow, turn: 7 } },
    });
  });

  it("切换没有成功：还是原来的", async () => {
    await open(signedInAs(USER));
    failure = OFFLINE;
    await act(async () => void expect(await switchTo(AUTUMN.id)).toBe(false));
    cleanup();
    await open({ localUserId: USER });
    expect(shown()).toMatch(/^ready 春季展 副本/);
  });

  it("切换的请求还没回来就退出登录：回来以后不把副本写回手机", async () => {
    await open(signedInAs(USER));
    let answer = () => {};
    api.mockImplementationOnce(
      () => new Promise((resolve) => (answer = () => resolve({ last_exhibition_id: AUTUMN.id }))),
    );
    let switched: Promise<boolean> = Promise.resolve(false);
    await act(async () => void (switched = switchTo(AUTUMN.id)));
    await deleteMeta([shellSnapshotKey(USER)]); // 退出登录时删副本（`signOutThisDevice`）
    await become({});
    answer();
    await switched;
    await pass(50);
    expect(await getMeta(shellSnapshotKey(USER))).toBeNull();
  });

  it("副本写不进手机：切换照样成功", async () => {
    await open(signedInAs(USER));
    const put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(() => {
      throw new DOMException("x", "QuotaExceededError");
    });
    await act(async () => void expect(await switchTo(AUTUMN.id)).toBe(true));
    await pass(50);
    expect(put).toHaveBeenCalled();
    put.mockRestore();
    expect(shown()).toMatch(/^ready 秋季展/);
  });

  it("同一台手机上的另一个账号：看不到这个人选的展会", async () => {
    await switchAndClose();
    await open({ localUserId: "user-2" });
    expect(shown()).toMatch(/^error -/);
    expect(queueProps.mock.lastCall![0].base).toBeNull();
  });
});

/*
 * 最后选的展会今天不在展期内时（PO、架构师 2027-01-01）：和网络正常时用同一套规则，选今天在展期内的那一个；
 * 副本里没有它，离线时先不动，登录恢复后按展期补选一次，只这一次，而且不打断正在记的内容。
 */
describe("用副本打开，最后选的展会今天不在展期内", () => {
  const OFFLINE = new ApiError("x", 0, undefined, "NETWORK");
  const day = (offset: number) =>
    exhibitionToday("Europe/Berlin", new Date(Date.now() + offset * 86_400_000));
  const dated = (id: string, name: string, from: number, to: number) => ({
    ...fair(id, name),
    start_date: day(from),
    end_date: day(to),
  });
  const ENDED = dated("fair-old", "昨天结束的展", -3, -1);
  const TODAY = dated("fair-today", "今天的展", 0, 2);
  const ALSO_TODAY = dated("fair-also", "今天的另一个展", -1, 1);
  const SOON = dated("fair-soon", "下周的展", 5, 7);
  const OPENS = [
    ["令牌过期、换新的很慢", UNREACHABLE, { localUserId: USER }],
    ["令牌过期、没有网络", OFFLINE, { localUserId: USER }],
    ["令牌没过期、没有网络", OFFLINE, signedInAs(USER)],
  ] as const;
  let online: unknown[] = [];
  let patches: string[] = [];
  /** 服务器记的“最近打开”。 */
  let last = ENDED.id;
  const base = () => queueProps.mock.lastCall![0].base;
  const savesInto = () => base().exhibition?.id as string | undefined;

  beforeEach(() => {
    online = [];
    patches = [];
    last = ENDED.id;
    api.mockImplementation(async (path, options) => {
      if (failure) throw failure;
      if (path === "/me") return me();
      if (path === "/profile") {
        if (options?.body)
          patches.push((last = JSON.parse(String(options.body)).last_exhibition_id));
        return { last_exhibition_id: last };
      }
      return { items: online, next_offset: null };
    });
  });
  const copyOf = (exhibitions: unknown[], currentId: string) =>
    setMeta(shellSnapshotKey(USER), { me: me(), exhibitions, currentId });
  async function recover(items: unknown[]) {
    online = items;
    failure = null;
    await become(signedInAs(USER, "t2"));
    await pass(6_000);
  }
  async function foreground() {
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    await pass(100);
  }

  describe.each(OPENS)("%s", (_how, down, state) => {
    it("今天的展会在副本里：选今天的，恢复后不变；打开时不写回服务器", async () => {
      await copyOf([ENDED, TODAY, SOON], ENDED.id);
      failure = down;
      await open(state);
      expect(shown()).toBe("ready 今天的展 副本 user-1@example.test");
      expect(savesInto()).toBe(TODAY.id);
      expect(patches).toEqual([]);
      await recover([ENDED, TODAY, SOON]);
      await foreground();
      expect(shown()).toBe("ready 今天的展 user-1@example.test");
    });

    it("今天的展会不在副本里：离线时保持原来的；连上以后换成今天的，只换这一次", async () => {
      await copyOf([ENDED, SOON], ENDED.id);
      failure = down;
      await open(state);
      expect(shown()).toBe("ready 昨天结束的展 副本 user-1@example.test");
      expect(savesInto()).toBe(ENDED.id);
      await recover([ENDED, TODAY, SOON]);
      expect(shown()).toBe("ready 今天的展 user-1@example.test");
      expect(savesInto()).toBe(TODAY.id);
      expect(patches).toEqual([TODAY.id]);
      // 之后用户自己选回已经结束的：这次打开期间不再改，切走再回来、断网再连上也一样。
      await act(async () => void expect(await switchTo(ENDED.id)).toBe(true));
      await foreground();
      failure = OFFLINE;
      await foreground();
      failure = null;
      await foreground();
      await become(signedInAs(USER, "t3"));
      await pass(6_000);
      expect(shown()).toBe("ready 昨天结束的展 user-1@example.test");
      expect(patches).toEqual([TODAY.id, ENDED.id]);
      // 重新打开页面：和 main 一样重新选。
      cleanup();
      await open(signedInAs(USER));
      expect(savesInto()).toBe(TODAY.id);
    });

    it("最后选的还没开始：和 main 联网打开一样，选今天的", async () => {
      await copyOf([ENDED, TODAY, SOON], SOON.id);
      failure = down;
      await open(state);
      expect(savesInto()).toBe(TODAY.id);
    });

    it("最后选的正在展期内，同时还有别的：保持用户选的", async () => {
      const list = [ENDED, TODAY, ALSO_TODAY, SOON];
      await copyOf(list, ALSO_TODAY.id);
      failure = down;
      await open(state);
      expect(savesInto()).toBe(ALSO_TODAY.id);
      last = TODAY.id; // 别的手机选了另一个
      await recover(list);
      await foreground();
      expect(savesInto()).toBe(ALSO_TODAY.id);
      expect(patches).toEqual([]);
    });

    it("今天有几个展会在展期内：离线时记到原来的；登录恢复后请用户选；没选又断网重开，还能记", async () => {
      const list = [ENDED, TODAY, ALSO_TODAY];
      await copyOf(list, ENDED.id);
      failure = down;
      await open(state);
      expect(savesInto()).toBe(ENDED.id);
      await recover(list);
      expect(shown()).toBe("ready - user-1@example.test");
      expect(base().exhibition).toBeNull();
      expect(patches).toEqual([]);
      await foreground();
      expect(base().exhibition).toBeNull();
      failure = down;
      cleanup();
      await open(state);
      expect(savesInto()).toBe(ENDED.id);
    });
  });

  it.each(OPENS)(
    "%s：在展会设置里延长了展期，第二天另一个展会开始，仍用延长的那个",
    async (_how, down, state) => {
      // 相当于昨天：副本里的日期还是改之前的。
      await copyOf([ENDED, TODAY], ENDED.id);
      const extended = { ...ENDED, end_date: TODAY.end_date };
      online = [ENDED, TODAY];
      await open(signedInAs(USER));
      await act(async () => void (await switchTo(ENDED.id)));
      await act(async () => saveSettings(extended as Exhibition));
      await pass(100);
      cleanup();
      failure = down;
      await open(state);
      expect(shown()).toBe("ready 昨天结束的展 副本 user-1@example.test");
      await recover([extended, TODAY]);
      expect(savesInto()).toBe(ENDED.id);
    },
  );

  it("改展会设置：只改副本里已有的那一行；没有副本时不新建", async () => {
    online = [ENDED];
    await open(signedInAs(USER));
    await pass(100);
    await act(async () => saveSettings({ ...ENDED, name: "改了名" } as Exhibition));
    await act(async () => saveSettings(TODAY as Exhibition));
    await pass(100);
    const key = shellSnapshotKey(USER);
    expect(await getMeta(key)).toMatchObject({
      exhibitions: [{ ...ENDED, name: "改了名" }],
      currentId: ENDED.id,
    });
    await deleteMeta([key]);
    await act(async () => saveSettings(ENDED as Exhibition));
    await pass(100);
    expect(await getMeta(key)).toBeFalsy();
  });

  /** 副本里没有今天的展会，用本机账号打开。 */
  async function openLackingToday() {
    await copyOf([ENDED, SOON], ENDED.id);
    failure = UNREACHABLE;
    await open({ localUserId: USER });
  }
  const ONLINE = [ENDED, TODAY, SOON];

  it("用副本打开时按展期选了今天的：登录恢复后副本也记住它，后来又多了一个也不退回昨天的", async () => {
    await copyOf([ENDED, TODAY], ENDED.id);
    failure = UNREACHABLE;
    await open({ localUserId: USER });
    await recover([ENDED, TODAY, ALSO_TODAY]);
    expect(savesInto()).toBe(TODAY.id);
    cleanup();
    failure = UNREACHABLE;
    await open({ localUserId: USER });
    expect(savesInto()).toBe(TODAY.id);
  });

  it("恢复后第一次读失败、第二次读到：仍然换一次", async () => {
    await openLackingToday();
    failure = new ApiError("x", 503);
    online = ONLINE;
    await become(signedInAs(USER, "t2"));
    await pass(100);
    expect(savesInto()).toBe(ENDED.id);
    failure = null;
    await pass(31_000); // 打开时算第一次失败，这是第二次：退避 30 秒
    expect(savesInto()).toBe(TODAY.id);
    expect(patches).toEqual([TODAY.id]);
  });

  it("只补选一次：决定以后，安静的重新读取不再换", async () => {
    await openLackingToday();
    await recover([ENDED, SOON]); // 这时服务器上也没有今天的：保持，算决定过了
    expect(savesInto()).toBe(ENDED.id);
    online = ONLINE;
    await foreground();
    expect(savesInto()).toBe(ENDED.id);
    cleanup();

    await openLackingToday();
    await recover(ONLINE);
    expect(savesInto()).toBe(TODAY.id);
    online = [...ONLINE, ALSO_TODAY];
    last = ALSO_TODAY.id; // 别的手机换了
    await foreground();
    expect(savesInto()).toBe(TODAY.id);
  });

  it("恢复时正在记：不换；用完以后再读一次才换", async () => {
    await openLackingToday();
    await keep(true);
    await recover(ONLINE);
    await foreground();
    expect(shown()).toBe("ready 昨天结束的展 user-1@example.test");
    expect(patches).toEqual([]);
    await keep(false);
    await pass(100);
    expect(savesInto()).toBe(TODAY.id);
    expect(patches).toEqual([TODAY.id]);
  });

  it("恢复时停在“名片已存到手机”：不换；离开以后才换。登录被拒绝时不算正在用", async () => {
    await openLackingToday();
    const page = renderHook(() => useCustomerOpen(true));
    await recover(ONLINE);
    expect(savesInto()).toBe(ENDED.id);
    page.unmount();
    await pass(100);
    expect(savesInto()).toBe(TODAY.id);

    renderHook(() => useCustomerOpen(true));
    await become({ refusedUserId: USER });
    expect(screen.queryByRole("button")).toBeNull();
    expect(router.replace).toHaveBeenCalledWith("/login?next=%2Frecord");
  });

  it("恢复时有没存进手机的内容：不换；处理完以后才换", async () => {
    await openLackingToday();
    await act(async () =>
      holdUnsaved({
        kind: "text",
        typed: "Marco",
        replaceItemId: null,
        path: "/record",
        context: { ownerUserId: USER } as never,
      }),
    );
    await recover(ONLINE);
    expect(savesInto()).toBe(ENDED.id);
    await act(async () => discardUnsaved(getUnsaved()[0]));
    await pass(100);
    expect(savesInto()).toBe(TODAY.id);
  });

  it("正常打开时选不出来：副本里留着服务器记的那个，断网重开还能记", async () => {
    online = [ENDED, TODAY, ALSO_TODAY];
    await open(signedInAs(USER));
    expect(base().exhibition).toBeNull();
    failure = OFFLINE;
    cleanup();
    await open(signedInAs(USER));
    expect(savesInto()).toBe(ENDED.id);
  });

  it("恢复之前用户自己换成功了：不再补选", async () => {
    await openLackingToday();
    failure = null;
    online = ONLINE;
    await act(async () => void expect(await switchTo(SOON.id)).toBe(true));
    await become(signedInAs(USER, "t2"));
    await pass(6_000);
    expect(savesInto()).toBe(SOON.id);
    expect(patches).toEqual([SOON.id]);
  });

  it("恢复后有几个在展期内：正在记时先不清空，用完才请用户选；服务器记的在展期内就用它", async () => {
    await openLackingToday();
    await keep(true);
    await recover([ENDED, TODAY, ALSO_TODAY]);
    expect(savesInto()).toBe(ENDED.id);
    await keep(false);
    await pass(100);
    expect(base().exhibition).toBeNull();
    expect(patches).toEqual([]);
    cleanup();
    await openLackingToday();
    last = ALSO_TODAY.id;
    await recover([ENDED, TODAY, ALSO_TODAY]);
    expect(savesInto()).toBe(ALSO_TODAY.id);
    expect(patches).toEqual([]); // 服务器本来就是它
  });

  it("换了账号：上一个人欠的补选不影响新的账号", async () => {
    await openLackingToday();
    online = [SOON, ENDED];
    last = SOON.id;
    failure = null;
    await become(signedInAs("user-2"));
    await pass(100);
    expect(savesInto()).toBe(SOON.id);
    online = [SOON, ENDED, TODAY];
    await foreground();
    expect(savesInto()).toBe(SOON.id);
    expect(patches).toEqual([]);
  });

  it("恢复后正在读的时候用户自己换了展会：以用户选的为准", async () => {
    await copyOf([ENDED, SOON], ENDED.id);
    failure = UNREACHABLE;
    await open({ localUserId: USER });
    failure = null;
    const waiting: (() => void)[] = [];
    const answer = api.getMockImplementation()!;
    online = [ENDED, TODAY, SOON];
    api.mockImplementation(async (path, options) => {
      if (!options?.body) await new Promise<void>((resolve) => waiting.push(resolve));
      return answer(path, options);
    });
    await become(signedInAs(USER, "t2"));
    await act(async () => void expect(await switchTo(SOON.id)).toBe(true));
    for (let i = 0; i < 4; i += 1) {
      await act(async () => waiting.splice(0).forEach((go) => go()));
      await pass(20);
    }
    expect(shown()).toBe("ready 下周的展 user-1@example.test");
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

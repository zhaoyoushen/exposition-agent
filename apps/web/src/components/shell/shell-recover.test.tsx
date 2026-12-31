import "fake-indexeddb/auto";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { deleteMeta, setMeta } from "@/lib/local-queue/store";
import { shellSnapshotKey } from "@/lib/sign-out";

/*
 * 打开时读不到 /me 和展会，恢复以后外壳自己读到（EA-M1A-01）。外壳是真的，接口是替身；
 * 队列只看外壳交给它的 `base`、`fromSnapshot`（上传见 device-queue.test.tsx 和 ea08-reopen-recover.spec.ts）。
 */
const USER = "user-1";
const api = vi.fn<(path: string) => Promise<unknown>>();
const queueProps = vi.fn();
vi.mock("next/navigation", () => ({
  usePathname: () => "/record",
  useRouter: () => ({ replace: vi.fn() }),
}));
vi.mock("../auth-provider", () => {
  const value = {
    session: { user: { id: "user-1", email: "a@example.test" } },
    loading: false,
    error: null,
  };
  return { useAuth: () => value };
});
vi.mock("../device/device-queue", () => ({
  forgetDeviceSession: () => undefined,
  DeviceQueueProvider: ({ children, ...props }: { children: React.ReactNode }) => {
    queueProps(props);
    return children;
  },
}));
vi.mock("../record/unsaved-capture-host", () => ({ UnsavedCaptureHost: () => null }));
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string) => api(path),
}));
const { AppShellRoot, useShell } = await import("./shell-provider");

const FAIR = { id: "fair-1", name: "春季展", timezone: "Europe/Berlin", start_date: "2026-01-01" };
const ME = {
  user_id: USER,
  display_name: "王小雨",
  role: "member",
  membership_epoch: "epoch-1",
  team: { id: "team-1", name: "展位团队", company_name: "", can_edit: false },
};
let failure: unknown = null;
const meReads = () => api.mock.calls.filter(([path]) => path === "/me").length;

function Probe() {
  const { status, current, offline, reload } = useShell();
  return (
    <button onClick={reload}>{`${status} ${current?.name ?? "-"}${offline ? " 副本" : ""}`}</button>
  );
}
const shown = () => screen.getByRole("button").textContent;
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
async function open() {
  render(
    <AppShellRoot>
      <Probe />
    </AppShellRoot>,
  );
  await vi.waitFor(() => expect(shown()).not.toMatch(/^loading/));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  await deleteMeta([shellSnapshotKey(USER)]);
  queueProps.mockClear();
  api.mockReset();
  api.mockImplementation(async (path) => {
    if (failure) throw failure;
    if (path === "/me") return ME;
    if (path === "/profile") return { last_exhibition_id: FAIR.id };
    return { items: [FAIR], next_offset: null };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const FAILURES = [
  ["超时", new ApiError("x", 0, undefined, "TIMEOUT")],
  ["没有网络", new ApiError("x", 0, undefined, "NETWORK")],
  ["503", new ApiError("x", 503)],
  ["408", new ApiError("x", 408)],
  ["499", new ApiError("x", 499)],
  ["离线时令牌过期，读不到会话", new ApiError("请先登录。", 401)],
] as const;

it.each(FAILURES)(
  "打开时%s：恢复后 5 秒一到就自己显示展会，中间不闪“读取中”",
  async (_n, error) => {
    failure = error;
    await open();
    expect(shown()).toBe("error -");
    const seen = new Set<string | null>();
    const watch = new MutationObserver(() => seen.add(shown()));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    failure = null;
    await pass(5100);
    expect(shown()).toBe("ready 春季展");
    watch.disconnect();
    expect([...seen]).toEqual(["ready 春季展"]);
    const reads = meReads();
    await pass(60_000); // 读到以后不再自己读
    expect(meReads()).toBe(reads);
  },
);

it("一直没恢复：每次只读 /me 一个请求，按 5 秒、30 秒退避", async () => {
  failure = new ApiError("x", 503);
  await open();
  const calls = api.mock.calls.length;
  await pass(5100);
  expect(api.mock.calls.slice(calls)).toEqual([["/me"]]);
  await pass(29_000);
  expect(api.mock.calls.length).toBe(calls + 1);
  await pass(1500);
  expect(api.mock.calls.slice(calls)).toEqual([["/me"], ["/me"]]);
  expect(shown()).toBe("error -");
});

it("恢复联网：不等退避，马上读到", async () => {
  failure = new ApiError("x", 503);
  await open();
  failure = null;
  window.dispatchEvent(new Event("online"));
  await pass(100);
  expect(shown()).toBe("ready 春季展");
});

it("回到前台：不等退避，马上读到", async () => {
  failure = new ApiError("x", 503);
  await open();
  failure = null;
  document.dispatchEvent(new Event("visibilitychange"));
  await pass(100);
  expect(shown()).toBe("ready 春季展");
});

it("用手机上的副本打开：恢复后自己换成真的，并告诉队列", async () => {
  await setMeta(shellSnapshotKey(USER), { me: ME, exhibitions: [FAIR], currentId: FAIR.id });
  failure = new ApiError("x", 0, undefined, "TIMEOUT");
  await open();
  expect(shown()).toBe("ready 春季展 副本");
  expect(queueProps.mock.lastCall![0]).toMatchObject({ fromSnapshot: true });
  failure = null;
  await pass(5100);
  expect(shown()).toBe("ready 春季展");
  expect(queueProps.mock.lastCall![0]).toMatchObject({ fromSnapshot: false });
});

it("“重新读取”照常：显示读取中，又失败时仍然自己再读", async () => {
  failure = new ApiError("x", 503);
  await open();
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  await user.click(screen.getByRole("button"));
  await vi.waitFor(() => expect(shown()).toBe("error -"));
  failure = null;
  await pass(5100);
  expect(shown()).toBe("ready 春季展");
});

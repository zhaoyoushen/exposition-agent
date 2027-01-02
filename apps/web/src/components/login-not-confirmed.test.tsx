import { act, cleanup, render, screen } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";

/*
 * 本机账号（登录存着、换新的还没有结果，ADR 0020）时，不在外壳里判断登录的几处：登录页、根目录按已登录
 * 处理；团队页不去登录页；客户页在登录恢复时不重新挂载。登录状态、外壳、路由、接口是替身。
 */
type Auth = {
  session: { user: { id: string } } | null;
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
const LOCAL: Auth = { ...OUT, localUserId: "user-1" };
const auth = { state: OUT, listeners: new Set<() => void>() };
const become = (state: Auth) =>
  act(async () => {
    auth.state = state;
    for (const listener of auth.listeners) listener();
  });
vi.mock("./auth-provider", () => ({
  useAuth: () =>
    useSyncExternalStore(
      (listener) => {
        auth.listeners.add(listener);
        return () => void auth.listeners.delete(listener);
      },
      () => auth.state,
    ),
}));
vi.mock("./shell/shell-provider", () => ({
  useShell: () => ({ status: "ready", current: null, userId: "user-1", refused: false }),
}));
vi.mock("./device/device-queue", () => ({
  useDeviceQueue: () => ({ items: [], online: true, inFlight: null }),
}));
const router = { push: vi.fn(), replace: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router, usePathname: () => "/team" }));
const api = vi.fn<(path: string) => Promise<unknown>>();
vi.mock("@/lib/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/api-client")>()),
  apiRequest: (path: string) => api(path),
}));
const { AuthForm, safeNext } = await import("./auth-form");
const { SignedOutOnly } = await import("./signed-in-redirect");
const { TeamPage } = await import("./team/team-page");
const { LeadDetail } = await import("./lead-detail");

beforeEach(() => {
  auth.state = LOCAL;
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/login");
  api.mockRejectedValue(
    new ApiError("连接不上，请检查网络后再试一次。", 0, undefined, "SESSION_UNREACHABLE"),
  );
});
afterEach(cleanup);

it("登录页：和已登录一样转走，回到 next", () => {
  window.history.replaceState(null, "", "/login?next=/me/sender");
  render(<AuthForm mode="login" />);
  expect(router.replace).toHaveBeenCalledWith("/me/sender");
});

it("登录页：被拒绝后到这里，不转走", () => {
  auth.state = { ...OUT, refusedUserId: "user-1" };
  render(<AuthForm mode="login" />);
  expect(router.replace).not.toHaveBeenCalled();
});

describe("登录后回到原来的页面（Designer login-refused.md 第 8 条）", () => {
  const id = "4b0b7a4e-5f0e-4f5e-9d1c-0c3c1f6f2a11";
  it.each([
    "/me/sender",
    "/me/company",
    `/inbox/review/${id}`,
    `/leads/${id}`,
    "/me/exhibitions/new",
  ])("%s", (path) => expect(safeNext(path)).toBe(path));
  it.each(["//evil.test", "/inbox/review/../x", "/inbox/review/a?b", "/me/other"])(
    "%s 仍不接受",
    (path) => expect(safeNext(path)).toBe("/record"),
  );
});

it("根目录：进记录首页，不闪介绍页", () => {
  render(<SignedOutOnly to="/record">介绍页</SignedOutOnly>);
  expect(screen.queryByText("介绍页")).toBeNull();
  expect(screen.getByRole("status").textContent).toBe("正在打开…");
  expect(router.replace).toHaveBeenCalledWith("/record");
});

it("团队页：不去登录页，显示网络原因", async () => {
  render(<TeamPage />);
  expect(await screen.findByText(/连接不上，请检查网络/)).toBeTruthy();
  expect(router.replace).not.toHaveBeenCalled();
  expect(screen.queryByText(/登录/)).toBeNull();
});

it("客户页：登录恢复时不重新挂载、不重新读取", async () => {
  render(<LeadDetail leadId="lead-1" />);
  await screen.findByText(/连接不上，请检查网络/);
  const reads = api.mock.calls.length;
  await become({ ...OUT, session: { user: { id: "user-1" } } });
  expect(api.mock.calls.length).toBe(reads);
});

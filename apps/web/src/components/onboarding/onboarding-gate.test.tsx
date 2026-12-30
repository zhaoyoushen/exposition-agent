import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * EA-21 什么时候出引导（架构师 2026-12-30）：标记读出来之前不画首页；读不出来当作做过；
 * 只有外壳数据刚从网络读到才出，离线打开（手机上的副本）不出，之后连上网也不突然换成引导。
 */

let shell = { status: "ready", offline: false };
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
const replace = vi.fn();
let pathname = "/record";
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => pathname,
}));
let leave: () => void = () => undefined;
vi.mock("./onboarding", () => ({
  Onboarding: ({ onLeave }: { onLeave: () => void }) => {
    leave = onLeave;
    return <p>引导</p>;
  },
}));
const getMeta = vi.fn();
const setMeta = vi.fn(async () => undefined);
vi.mock("@/lib/local-queue/store", () => ({ getMeta, setMeta }));
const { forgetOnboardingSession } = await import("@/lib/onboarding");
const { OnboardingGate } = await import("./onboarding-gate");

const gate = () => (
  <OnboardingGate userId="u1">
    <p>首页</p>
  </OnboardingGate>
);
const flush = () => act(async () => undefined);

beforeEach(() => {
  shell = { status: "ready", offline: false };
  pathname = "/record";
  replace.mockClear();
  setMeta.mockClear();
  getMeta.mockReset().mockResolvedValue(null);
  forgetOnboardingSession();
});
afterEach(cleanup);

describe("出不出引导", () => {
  it("标记读出来之前只显示“正在读取…”，不先画首页", async () => {
    let answer: (value: unknown) => void = () => undefined;
    getMeta.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(gate());
    expect(screen.getByRole("status").textContent).toBe("正在读取…");
    expect(screen.queryByText("首页")).toBeNull();
    await act(async () => answer(null));
    expect(screen.getByText("引导")).toBeTruthy();
    expect(screen.queryByText("首页")).toBeNull();
    expect(getMeta).toHaveBeenCalledWith("onboarding_done:u1");
  });

  it("做过了：直接是首页", async () => {
    getMeta.mockResolvedValue(true);
    render(gate());
    await flush();
    expect(screen.getByText("首页")).toBeTruthy();
    expect(screen.queryByText("引导")).toBeNull();
  });

  it("读到过“做过”：这次打开期间换页回来（布局重新挂载）直接是首页，不再读、不闪“正在读取…”", async () => {
    getMeta.mockResolvedValue(true);
    const first = render(gate());
    await flush();
    first.unmount();
    getMeta.mockClear();
    render(gate());
    expect(screen.getByText("首页")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(getMeta).not.toHaveBeenCalled();
  });

  it("离开引导之后换页回来也一样", async () => {
    const first = render(gate());
    await flush();
    await act(async () => leave());
    first.unmount();
    getMeta.mockClear();
    render(gate());
    expect(screen.getByText("首页")).toBeTruthy();
    expect(getMeta).not.toHaveBeenCalled();
  });

  it("手机存储读不出来：当作做过", async () => {
    getMeta.mockRejectedValue(new Error("IndexedDB unavailable"));
    render(gate());
    await flush();
    expect(screen.getByText("首页")).toBeTruthy();
  });

  it("没做过、外壳还在读取：等着，读到后出引导", async () => {
    shell = { status: "loading", offline: false };
    const view = render(gate());
    await flush();
    expect(screen.getByRole("status").textContent).toBe("正在读取…");
    expect(screen.queryByText("首页")).toBeNull();
    shell = { status: "ready", offline: false };
    view.rerender(gate());
    expect(screen.getByText("引导")).toBeTruthy();
  });

  it("离线打开（外壳用手机上的副本）：不出引导；之后连上网也不换成引导，标记不记", async () => {
    shell = { status: "ready", offline: true };
    const view = render(gate());
    await flush();
    expect(screen.getByText("首页")).toBeTruthy();
    shell = { status: "ready", offline: false };
    view.rerender(gate());
    expect(screen.getByText("首页")).toBeTruthy();
    expect(screen.queryByText("引导")).toBeNull();
    // 换一页再回来（布局重新挂载）也一样；要到下次整页打开才出。
    view.unmount();
    render(gate());
    await flush();
    expect(screen.getByText("首页")).toBeTruthy();
    expect(setMeta).not.toHaveBeenCalled();
  });

  it("外壳读取失败：显示页面自己的出错，不出引导；重新读取成功后出", async () => {
    shell = { status: "error", offline: false };
    const view = render(gate());
    await flush();
    expect(screen.getByText("首页")).toBeTruthy();
    shell = { status: "loading", offline: false };
    view.rerender(gate());
    expect(screen.queryByText("首页")).toBeNull();
    shell = { status: "ready", offline: false };
    view.rerender(gate());
    expect(screen.getByText("引导")).toBeTruthy();
  });

  it("离开引导：记下标记，回到首页", async () => {
    render(gate());
    await flush();
    await act(async () => leave());
    expect(setMeta).toHaveBeenCalledWith("onboarding_done:u1", true);
    expect(screen.getByText("首页")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it("在别的标签页（例如“我的”）上出的引导：离开后去“记录”首页", async () => {
    pathname = "/me";
    render(gate());
    await flush();
    await act(async () => leave());
    expect(replace).toHaveBeenCalledWith("/record");
  });

  it("标记写不进去也照样离开引导", async () => {
    setMeta.mockRejectedValueOnce(new Error("quota"));
    render(gate());
    await flush();
    await act(async () => leave());
    expect(screen.getByText("首页")).toBeTruthy();
  });
});

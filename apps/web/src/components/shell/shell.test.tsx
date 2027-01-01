import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncPill, syncLabel, type SyncStatus } from "../ui/sync-pill";
import { AppPage } from "./app-page";

/*
 * 外壳的结构测试：底部栏位置约定、同步胶囊的接口（角标刷新时机见 use-exhibition-counts.test.tsx）。
 * 真实的 sticky 位置和截图在 Playwright（tests/app-shell.spec.ts）里用真实浏览器检查。
 */

const pathname = { value: "/record" };
const shell = {
  current: { id: "fair-1" },
  counts: null as { recorded_today: number; needs_action: number; confirmed: number } | null,
};
vi.mock("next/navigation", () => ({ usePathname: () => pathname.value }));
vi.mock("./shell-provider", () => ({ useShell: () => shell }));
// 底部导航也读本机队列（本机的转写失败算进角标、24 小时警告的“记录”红点）：这里给一个空队列。
vi.mock("../device/device-queue", () => ({ useDeviceQueue: () => ({ items: [] }) }));
const { BottomNav, isActive } = await import("./bottom-nav");

afterEach(() => {
  cleanup();
});

describe("SyncPill", () => {
  const cases: Array<[SyncStatus, string]> = [
    [{ kind: "synced" }, "已全部上传"],
    [{ kind: "uploading", count: 2 }, "正在上传 2 条"],
    [{ kind: "pending", count: 2 }, "2 条未上传"],
    [{ kind: "offline" }, "离线"],
    [{ kind: "failed", count: 1 }, "1 条无法上传"],
  ];
  it.each(cases)("%o 显示“%s”，高 44px", (status, label) => {
    render(<SyncPill status={status} />);
    expect(syncLabel(status)).toBe(label);
    const text = screen.getByRole("status");
    expect(text.textContent).toBe(label);
    expect(text.parentElement?.className).toContain("min-h-11");
  });

  it("没有面板可打开时不是按钮；传 onOpen 时是按钮", () => {
    const { rerender } = render(<SyncPill status={{ kind: "synced" }} />);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<SyncPill status={{ kind: "synced" }} onOpen={() => {}} />);
    expect(screen.getByRole("button", { name: "已全部上传，查看手机上的内容" })).toBeTruthy();
  });
});

describe("AppPage", () => {
  it("容器 flex min-h-dvh flex-col，内容区 flex-1，底部栏是最后一个子元素", () => {
    const { container } = render(
      <AppPage header={<header>顶</header>} footer={<section aria-label="操作">栏</section>}>
        内容
      </AppPage>,
    );
    const page = container.firstElementChild!;
    expect(page.className).toContain("flex min-h-dvh flex-col");
    expect(page.className).not.toContain("overflow-hidden");
    expect(page.querySelector("main")!.className).toContain("flex-1");
    expect(page.lastElementChild!.getAttribute("aria-label")).toBe("操作");
  });
});

describe("BottomNav", () => {
  it("四个入口，当前入口 aria-current=page；子页面也算选中", () => {
    pathname.value = "/me/exhibitions";
    render(<BottomNav />);
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(["记录", "待处理", "客户", "我的"]);
    expect(within(nav).getByRole("link", { name: "我的" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(within(nav).getByRole("link", { name: "记录" }).getAttribute("aria-current")).toBeNull();
    expect(isActive("/leads/abc", "/leads")).toBe(true);
    expect(isActive("/leadsx", "/leads")).toBe(false);
  });

  it("有待处理数量时显示角标，并写进链接名称", () => {
    pathname.value = "/record";
    shell.counts = { recorded_today: 8, needs_action: 5, confirmed: 2 };
    render(<BottomNav />);
    expect(screen.getByRole("link", { name: "待处理，5 条" })).toBeTruthy();
    shell.counts = null;
  });
});

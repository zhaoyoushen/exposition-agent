import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearFlashNotice,
  setFlashNotice,
  showFlashNotice,
  takeFlashNotice,
} from "@/lib/flash-notice";
import { FlashNotice } from "./flash-notice";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

afterEach(() => {
  cleanup();
  takeFlashNotice();
});

describe("跨页提示条", () => {
  it("setFlashNotice 留给下一页：正显示着的提示条不拿走它（/join 点“不加入”）", () => {
    const { unmount } = render(<FlashNotice />);
    act(() => setFlashNotice("没有加入"));
    expect(screen.queryByText("没有加入")).toBeNull();
    unmount();
    render(<FlashNotice />);
    expect(screen.getByText("没有加入")).toBeTruthy();
  });

  it("showFlashNotice：这一页有提示条就马上显示，只显示一次；没有就留到下一页", () => {
    const { unmount } = render(<FlashNotice />);
    act(() => showFlashNotice("已存到手机"));
    expect(screen.getByText("已存到手机")).toBeTruthy();
    expect(takeFlashNotice()).toBeNull();
    unmount();
    showFlashNotice("第二条");
    render(<FlashNotice />);
    expect(screen.getByText("第二条")).toBeTruthy();
  });

  it("clearFlashNotice：只清掉这个名字的，正显示着的和还没显示的都清；别的留着", () => {
    const { unmount } = render(<FlashNotice />);
    act(() => showFlashNotice({ key: "a", text: "没录到", sticky: true }));
    act(() => clearFlashNotice("b"));
    expect(screen.getByText("没录到")).toBeTruthy();
    act(() => clearFlashNotice("a"));
    expect(screen.queryByText("没录到")).toBeNull();
    act(() => showFlashNotice("密码已经改好"));
    act(() => clearFlashNotice("a"));
    expect(screen.getByText("密码已经改好")).toBeTruthy();
    unmount();
    setFlashNotice("没有名字的");
    clearFlashNotice("a");
    expect(takeFlashNotice()?.text).toBe("没有名字的");
    setFlashNotice({ key: "a", text: "没录到" });
    clearFlashNotice("a");
    expect(takeFlashNotice()).toBeNull();
  });
});

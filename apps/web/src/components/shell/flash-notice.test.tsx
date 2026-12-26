import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFlashNotice, showFlashNotice, takeFlashNotice } from "@/lib/flash-notice";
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
});

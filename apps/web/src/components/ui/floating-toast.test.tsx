import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FloatingToast, TOAST_MS } from "./floating-toast";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("FloatingToast（EA-20 加“不自动消失 + 一个动作”的变体，EA-08 复用）", () => {
  it("默认 4 秒后调用 onHide；没有动作按钮", () => {
    vi.useFakeTimers();
    const onHide = vi.fn();
    render(<FloatingToast text="已保存" onHide={onHide} />);
    expect(screen.getByRole("status").textContent).toContain("已保存");
    expect(screen.queryByRole("button")).toBeNull();
    act(() => vi.advanceTimersByTime(TOAST_MS - 1));
    expect(onHide).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onHide).toHaveBeenCalledTimes(1);
  });

  it("stays：不自动消失；右侧动作按钮可点", () => {
    vi.useFakeTimers();
    const onHide = vi.fn();
    const onClick = vi.fn();
    render(
      <FloatingToast
        text="没有加入“Nordwind 外贸”。"
        stays
        onHide={onHide}
        action={{ label: "知道了", onClick }}
      />,
    );
    act(() => vi.advanceTimersByTime(TOAST_MS * 3));
    expect(onHide).not.toHaveBeenCalled();
    act(() => screen.getByRole("button", { name: "知道了" }).click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("没有文字时不渲染；不给 onHide 时由调用方自己计时（PR #41 的用法不变）", () => {
    const { container, rerender } = render(<FloatingToast text={null} />);
    expect(container.innerHTML).toBe("");
    rerender(<FloatingToast text="已删除" />);
    expect(screen.getByRole("status").textContent).toContain("已删除");
  });
});

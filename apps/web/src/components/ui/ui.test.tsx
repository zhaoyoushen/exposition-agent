import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ActionBar } from "./action-bar";
import { Banner, BannerAction } from "./banner";
import { Button, buttonClassName } from "./button";
import { Card } from "./card";
import { EmptyState } from "./empty-state";
import { Sheet } from "./sheet";
import { StatusChip, type StatusTone } from "./status-chip";

/*
 * 结构与可访问性测试：检查语义元素、可访问名称、默认属性和回调，不断言具体颜色值
 * （色值的对比度由 src/app/tokens.test.ts 守护；这里只断言结构和设计约定的工具类）。
 */

afterEach(cleanup);

describe("Button", () => {
  it("默认 type=button，避免在表单里意外提交", () => {
    render(<Button>存下来</Button>);
    expect(screen.getByRole("button", { name: "存下来" }).getAttribute("type")).toBe("button");
  });

  it("显式 submit 时保留，并透传 disabled 和点击", async () => {
    const onClick = vi.fn();
    render(
      <>
        <Button type="submit">提交</Button>
        <Button onClick={onClick}>可点</Button>
        <Button disabled onClick={onClick}>
          不可点
        </Button>
      </>,
    );
    expect(screen.getByRole("button", { name: "提交" }).getAttribute("type")).toBe("submit");
    await userEvent.click(screen.getByRole("button", { name: "可点" }));
    await userEvent.click(screen.getByRole("button", { name: "不可点" }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("所有变体都有 48px 触控高度、键盘焦点环、手机按下态，禁用不用透明度", () => {
    for (const variant of ["primary", "secondary", "ghost", "danger", "danger-solid"] as const) {
      const cls = buttonClassName({ variant }).split(" ");
      expect(cls).toContain("min-h-12");
      expect(cls).toContain("focus-visible:outline-3");
      // 焦点环颜色常驻（不带 focus-visible 前缀）：否则 transition-colors 会让焦点环
      // 从白色过渡到蓝色，聚焦瞬间对比度不足 3:1（QA EA-QA-09）。
      expect(cls).toContain("outline-flow");
      expect(cls).not.toContain("focus-visible:outline-flow");
      expect(cls.some((c) => c.startsWith("active:bg-"))).toBe(true);
      // 正在加载（aria-busy）的按钮在禁用的 Sheet 里保持原色，所以禁用样式排除 aria-busy。
      expect(cls).toContain("disabled:not-aria-busy:bg-neutral-tint");
      expect(cls).toContain("disabled:not-aria-busy:text-muted");
      expect(cls.some((c) => c.includes("opacity"))).toBe(false);
    }
    expect(buttonClassName({ variant: "danger" }).split(" ")).toContain("border-alert");
    expect(buttonClassName({ block: true }).split(" ")).toContain("w-full");
  });

  it("size=lg 是 56px", () => {
    const cls = buttonClassName({ size: "lg" }).split(" ");
    expect(cls).toContain("min-h-14");
    expect(cls).not.toContain("min-h-12");
  });

  it("loading：显示旋转圈、aria-busy，点击无效且不触发提交，但不设原生 disabled", async () => {
    const onClick = vi.fn();
    const onSubmit = vi.fn((event: Event) => event.preventDefault());
    render(
      <form onSubmit={(e) => onSubmit(e.nativeEvent)}>
        <Button type="submit" loading onClick={onClick}>
          正在保存
        </Button>
      </form>,
    );
    const button = screen.getByRole("button", { name: "正在保存" });
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(button.querySelector("[data-spinner]")!.className).toContain("size-4");
    await userEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("StatusChip", () => {
  const tones: StatusTone[] = ["local", "processing", "review", "confirmed", "failed", "note"];

  it("每种语气都显示文字；除 note 外都带一个对读屏隐藏的图形", () => {
    for (const tone of tones) {
      const { container, unmount } = render(<StatusChip tone={tone}>状态{tone}</StatusChip>);
      const chip = container.firstElementChild!;
      expect(chip.textContent).toBe(`状态${tone}`);
      expect(chip.getAttribute("data-tone")).toBe(tone);
      const icons = chip.querySelectorAll('[aria-hidden="true"]');
      expect(icons.length).toBe(tone === "note" ? 0 : 1);
      unmount();
    }
  });

  it("spinner：红色标签也画转圈，代替感叹号（“已到期，正在上传”）", () => {
    const { container } = render(
      <StatusChip tone="failed" spinner>
        已到期，正在上传
      </StatusChip>,
    );
    expect(container.querySelectorAll("[data-spinner]")).toHaveLength(1);
    expect(container.querySelector("svg")).toBeNull();
  });

  it("所有语气统一 24px 高、1.5px 边框；只有待确认用黄框", () => {
    for (const tone of tones) {
      const { container, unmount } = render(<StatusChip tone={tone}>x</StatusChip>);
      const cls = container.firstElementChild!.className.split(" ");
      expect(cls).toContain("h-6");
      expect(cls).toContain("border-[1.5px]");
      expect(cls).toContain(tone === "review" ? "border-signal" : "border-transparent");
      unmount();
    }
  });

  it("旋转圈只在未开启“减少动态效果”时转动", () => {
    const { container } = render(<StatusChip tone="processing">整理中</StatusChip>);
    const spinner = container.querySelector('[aria-hidden="true"]')!;
    expect(spinner.className).toContain("motion-safe:animate-spin");
    expect(spinner.className).not.toMatch(/(^|\s)animate-spin/);
  });
});

describe("Card", () => {
  it("按 as 渲染语义元素，padded=false 时不加内边距", () => {
    const { container } = render(
      <Card as="article" padded={false} aria-label="客户">
        内容
      </Card>,
    );
    const el = container.firstElementChild!;
    expect(el.tagName).toBe("ARTICLE");
    expect(el.className.split(" ")).not.toContain("p-4");
  });
});

describe("ActionBar", () => {
  it("是带名字的 region 地标，并为 iOS 安全区留出底部空间", () => {
    render(
      <ActionBar label="确认操作">
        <Button>确认客户资料</Button>
      </ActionBar>,
    );
    const region = screen.getByRole("region", { name: "确认操作" });
    expect(within(region).getByRole("button", { name: "确认客户资料" })).toBeTruthy();
    expect(region.className).toContain("env(safe-area-inset-bottom)");
    expect(region.className.split(" ")).toContain("bottom-0");
  });
});

describe("Banner", () => {
  it("alert 用 role=alert，warn/info 用 role=status", () => {
    render(
      <>
        <Banner tone="alert" title="1 条明天删除" />
        <Banner tone="warn" title="3 条还在手机上" action={<BannerAction>立即同步</BannerAction>}>
          连上网络后会自动上传。
        </Banner>
        <Banner tone="info" title="正在整理" />
      </>,
    );
    expect(screen.getByRole("alert").textContent).toContain("1 条明天删除");
    const statuses = screen.getAllByRole("status");
    expect(statuses).toHaveLength(2);
    expect(within(statuses[0]).getByRole("button", { name: "立即同步" })).toBeTruthy();
    expect(statuses[0].textContent).toContain("连上网络后会自动上传。");
    const action = within(statuses[0]).getByRole("button", { name: "立即同步" });
    expect(action.getAttribute("type")).toBe("button");
    expect(action.className.split(" ")).toEqual(
      expect.arrayContaining(["min-h-12", "text-current", "font-bold", "underline"]),
    );
  });
});

describe("EmptyState", () => {
  it("一句话标题 + 行动按钮，标题级别可调", () => {
    render(<EmptyState title="还没有客户" action={<Button>说一位客户</Button>} headingLevel={3} />);
    expect(screen.getByRole("heading", { level: 3, name: "还没有客户" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "说一位客户" })).toBeTruthy();
  });
});

describe("Sheet", () => {
  // jsdom 没有实现 <dialog> 的 showModal/close；这里补最小替身，只验证组件如何驱动它们。
  // 真实的模态、焦点和 Esc 行为由 tests/ui-preview.spec.ts 在真实浏览器里验证。
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    });
  });

  it("open 驱动 showModal/close，标题即对话框名称", () => {
    const { rerender } = render(
      <Sheet open={false} onClose={() => {}} title="同步详情">
        正文
      </Sheet>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(
      <Sheet open onClose={() => {}} title="同步详情">
        正文
      </Sheet>,
    );
    expect(screen.getByRole("dialog", { name: "同步详情" })).toBeTruthy();
    rerender(
      <Sheet open onClose={() => {}} title="同步详情" description="还有 3 条没上传">
        正文
      </Sheet>,
    );
    expect(
      screen.getByRole("dialog", { name: "同步详情", description: "还有 3 条没上传" }),
    ).toBeTruthy();
    rerender(
      <Sheet open={false} onClose={() => {}} title="同步详情">
        正文
      </Sheet>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("关闭按钮、Esc（cancel 事件）都只通知调用方，不自行关闭", async () => {
    const onClose = vi.fn();
    render(
      <Sheet open onClose={onClose} title="同步详情" closeLabel="收起">
        正文
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog", { name: "同步详情" });
    await userEvent.click(within(dialog).getByRole("button", { name: "收起" }));
    const cancel = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(dialog.hasAttribute("open")).toBe(true);
  });

  it("busy 时：面板内按钮全部不可用（含关闭），Esc 和点遮罩都不关闭；加载中的按钮保持忙碌且保留焦点", async () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <Sheet open busy onClose={onClose} title="移除 李强？">
        <Button loading>正在移除</Button>
        <Button variant="ghost">先不移除</Button>
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog", { name: "移除 李强？" });
    const close = within(dialog).getByRole("button", { name: "关闭" }) as HTMLButtonElement;
    const cancelButton = within(dialog).getByRole("button", {
      name: "先不移除",
    }) as HTMLButtonElement;
    // 不用原生 disabled（会把焦点拿走，EA-20 第 15 条）：aria-disabled + 面板拦截点击。
    expect(close.matches(":disabled")).toBe(false);
    expect(close.getAttribute("aria-disabled")).toBe("true");
    expect(cancelButton.getAttribute("aria-disabled")).toBe("true");
    const loading = within(dialog).getByRole("button", { name: "正在移除" });
    expect(loading.getAttribute("aria-busy")).toBe("true");
    loading.focus();
    expect(document.activeElement).toBe(loading);
    await userEvent.click(close);
    await userEvent.click(cancelButton);
    const cancel = new Event("cancel", { cancelable: true });
    dialog.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    await userEvent.click(dialog); // 点遮罩：事件目标是 dialog 本身
    expect(onClose).not.toHaveBeenCalled();
    // 结束后恢复：同样的操作会通知调用方。
    rerender(
      <Sheet open onClose={onClose} title="移除 李强？">
        <Button variant="ghost">先不移除</Button>
      </Sheet>,
    );
    await userEvent.click(screen.getByRole("dialog"));
    expect(onClose).toHaveBeenCalledTimes(1);
    // 结束后去掉面板加上的 aria-disabled，焦点仍在原来的按钮上。
    expect(screen.getByRole("button", { name: "关闭" }).hasAttribute("aria-disabled")).toBe(false);
  });

  /** Chromium 连按几次 Esc 或安卓返回键后不再问页面，直接关掉对话框：只有 close 事件，没有可拦的 cancel。 */
  const forceClose = (dialog: HTMLElement) =>
    act(() => {
      dialog.removeAttribute("open");
      dialog.dispatchEvent(new Event("close"));
    });

  it("页面还要它开着时被浏览器强行关掉：马上重新打开，焦点在主按钮；多少次都一样", () => {
    render(
      <Sheet open alert hideClose onClose={() => undefined} title="没存进手机">
        <Button>再存一次</Button>
      </Sheet>,
    );
    const dialog = screen.getByRole("alertdialog");
    for (let i = 0; i < 10; i += 1) {
      forceClose(dialog);
      expect(dialog.hasAttribute("open")).toBe(true);
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "再存一次" }));
    }
  });

  it("busy 时被强行关掉：重新打开，不当成用户要求关闭", () => {
    const onClose = vi.fn();
    render(
      <Sheet open busy onClose={onClose} title="移除 李强？">
        <Button loading>正在移除</Button>
      </Sheet>,
    );
    const dialog = screen.getByRole("dialog");
    forceClose(dialog);
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("普通面板被强行关掉：通知调用方，照常关闭，不会再打开", () => {
    const onClose = vi.fn();
    function Ordinary() {
      const [open, setOpen] = useState(true);
      return (
        <Sheet
          open={open}
          onClose={() => {
            onClose();
            setOpen(false);
          }}
          title="同步详情"
        >
          正文
        </Sheet>
      );
    }
    render(<Ordinary />);
    const dialog = screen.getByRole("dialog");
    forceClose(dialog);
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("标题可以在任意位置折行，长名字不会把“关闭”挤出屏幕", () => {
    render(
      <Sheet open onClose={() => {}} title="averyveryverylongemailaddress@example.test">
        正文
      </Sheet>,
    );
    const heading = screen.getByRole("heading", { name: /averyvery/ });
    expect(heading.className).toContain("[overflow-wrap:anywhere]");
    expect(heading.className).toContain("min-w-0");
    // 说明和内容区同样任意位置折行（Designer N2）。
    const dialog = screen.getByRole("dialog");
    const wrapping = dialog.querySelectorAll(".\\[overflow-wrap\\:anywhere\\]");
    expect(wrapping.length).toBeGreaterThanOrEqual(2);
  });
});

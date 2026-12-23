import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { failureReason, type Processing } from "@/lib/lead-fields";
import { Banner, BannerAction } from "../ui/banner";
import { DeleteRecordSheet } from "./delete-record-sheet";
import { LeadProcessingTag } from "./lead-processing-tag";
import { ProcessingBanner } from "./processing-banner";

/* EA-05+06 / EA-06b 的界面写法（states.md §4.2）：文案按 failure_kind 和 delete_effect 选。 */

afterEach(cleanup);

const base: Processing = {
  state: "idle",
  count: 0,
  run_id: null,
  error_code: null,
  failure_kind: null,
  has_pending_draft: false,
};

function banner(processing: Partial<Processing>, extra: Record<string, unknown> = {}) {
  const onRetry = vi.fn();
  render(
    <ProcessingBanner
      processing={{ ...base, ...processing }}
      connectionLost={false}
      retryReason={null}
      retrying={false}
      retryBlocked={false}
      onRetry={onRetry}
      {...extra}
    />,
  );
  return onRetry;
}

describe("failureReason", () => {
  it("四种原因句，界面只看类别不看错误码", () => {
    expect(failureReason("temporary", false)).toBe("AI 这次没整理出来，可以过一会儿再试。");
    expect(failureReason(null, false)).toBe("AI 这次没整理出来，可以过一会儿再试。");
    expect(failureReason("not_configured", true)).toBe("AI 服务暂时用不了，请稍后再重新整理。");
    expect(failureReason("data_invalid", true)).toContain("请先检查并保存待确认的资料");
    expect(failureReason("data_invalid", false)).toBe(
      "这位客户已保存的资料有问题，暂时整理不了。请截图告诉团队管理员。",
    );
  });
});

describe("ProcessingBanner", () => {
  it("全部整理好时不显示", () => {
    const { container } = render(
      <ProcessingBanner
        processing={base}
        connectionLost={false}
        retryReason={null}
        retrying={false}
        retryBlocked={false}
        onRetry={() => undefined}
      />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("整理中：info，没有按钮；连接不上时换正文", () => {
    banner({ state: "processing", count: 2 }, { connectionLost: true });
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("正在整理 2 条记录");
    expect(status.textContent).toContain("连接不上，暂时看不到最新进度。");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("失败：alert，两段正文，按钮在正文下面，点了调用一次重新整理", async () => {
    const onRetry = banner({ state: "failed", count: 2, failure_kind: "temporary" });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("有 2 条记录整理失败");
    expect(alert.textContent).toContain("原文已保存，不会丢。这 2 条的内容还没有进到客户资料里。");
    const button = screen.getByRole("button", { name: "重新整理" });
    // 按钮在正文容器里（正文下面），不是右侧的独立列。
    expect(button.closest(".min-w-0")).not.toBeNull();
    await userEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("提交中显示“正在提交…”且不能再点；表单有没保存的修改时禁用并提示", () => {
    banner({ state: "failed", count: 1 }, { retrying: true });
    expect(screen.getByRole("button", { name: "正在提交…" }).hasAttribute("disabled")).toBe(true);
    cleanup();
    banner({ state: "failed", count: 1 }, { retryBlocked: true });
    expect(screen.getByRole("button", { name: "重新整理" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("请先保存正在编辑的草稿");
  });
});

describe("Banner actionPlacement", () => {
  it("below 把动作放进正文列，end（默认）放在右侧", () => {
    render(
      <>
        <Banner
          tone="alert"
          title="下面"
          actionPlacement="below"
          action={<BannerAction>甲</BannerAction>}
        >
          说明
        </Banner>
        <Banner tone="warn" title="右侧" action={<BannerAction>乙</BannerAction>} />
      </>,
    );
    expect(screen.getByRole("button", { name: "甲" }).closest(".min-w-0")).not.toBeNull();
    expect(screen.getByRole("button", { name: "乙" }).closest(".min-w-0")).toBeNull();
  });
});

describe("DeleteRecordSheet", () => {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
    HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    });
  });

  function sheet(effect: "none" | "rebuild" | "discard", edited: boolean) {
    render(
      <DeleteRecordSheet
        sequence={3}
        effect={effect}
        edited={edited}
        busy={false}
        error={null}
        onConfirm={() => undefined}
        onClose={() => undefined}
      />,
    );
  }

  it.each([
    ["none", false, "已经整理出来的客户资料不会变。", "删除这条记录", false],
    ["rebuild", false, "会按剩下的记录重新整理一遍。", "删除这条记录", false],
    ["rebuild", true, "会按剩下的记录重新整理一遍。", "仍然删除", true],
    ["discard", false, "会一起删除。", "删除这条记录", false],
    ["discard", true, "会一起删除。", "仍然删除", true],
    ["none", true, "已经整理出来的客户资料不会变。", "删除这条记录", false],
  ] as const)("%s / 改过=%s", (effect, edited, body, action, warned) => {
    sheet(effect, edited);
    expect(screen.getByRole("heading", { name: "删除第 3 条记录？" })).toBeTruthy();
    expect(document.body.textContent).toContain(body);
    expect(screen.getByRole("button", { name: action })).toBeTruthy();
    expect(screen.queryByText("手动改过的内容会丢掉") !== null).toBe(warned);
  });
});

describe("LeadProcessingTag", () => {
  it("只显示整理中和整理失败两种", () => {
    const { rerender, container } = render(<LeadProcessingTag state="processing" />);
    expect(container.textContent).toContain("整理中");
    rerender(<LeadProcessingTag state="failed" />);
    expect(container.textContent).toContain("整理失败");
    rerender(<LeadProcessingTag state="idle" />);
    expect(container.textContent).toBe("");
  });
});

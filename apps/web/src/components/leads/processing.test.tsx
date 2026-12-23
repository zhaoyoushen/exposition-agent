import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { failureReason, type Processing } from "@/lib/lead-fields";
import { Banner, BannerAction } from "../ui/banner";
import { DeleteRecordSheet, type DeleteFailure, type DeletePhase } from "./delete-record-sheet";
import { retryUnclearReason } from "@/lib/request-failure";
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
    // 按钮在正文容器里（正文下面），不是右侧的独立列；但不在 live region 里，
    // 按钮文字变化不让读屏重读整条横幅。
    expect(button.closest(".min-w-0")).not.toBeNull();
    expect(alert.contains(button)).toBe(false);
    expect(button.className).toContain("min-h-11");
    expect(button.className).not.toContain("min-h-12");
    await userEvent.click(button);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("提交中显示“正在提交…”且不能再点；表单有没保存的修改时禁用并提示", () => {
    banner({ state: "failed", count: 1 }, { retrying: true });
    expect(screen.getByRole("button", { name: "正在提交…" }).hasAttribute("disabled")).toBe(true);
    cleanup();
    cleanup();
    banner(
      { state: "failed", count: 1 },
      { retrying: true, retryReason: "没能开始整理。连接超时，请再试一次。" },
    );
    // 再点一次时原因句保持上一次的，不闪回默认的原因句。
    expect(screen.getByRole("alert").textContent).toContain("没能开始整理。连接超时");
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

  function sheet(
    effect: "none" | "rebuild" | "discard",
    edited: boolean,
    failure: DeleteFailure | null = null,
    phase: DeletePhase = "idle",
  ) {
    const onConfirm = vi.fn();
    const onRecheck = vi.fn();
    render(
      <DeleteRecordSheet
        sequence={3}
        effect={effect}
        edited={edited}
        phase={phase}
        failure={failure}
        onConfirm={onConfirm}
        onRecheck={onRecheck}
        onClose={() => undefined}
      />,
    );
    return { onConfirm, onRecheck };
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

describe("DeleteRecordSheet 失败（Designer PR #41 复核第 2、3 处）", () => {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
  });

  function sheet(failure: DeleteFailure | null, phase: DeletePhase = "idle") {
    const onConfirm = vi.fn();
    const onRecheck = vi.fn();
    render(
      <DeleteRecordSheet
        sequence={2}
        effect="rebuild"
        edited
        phase={phase}
        failure={failure}
        onConfirm={onConfirm}
        onRecheck={onRecheck}
        onClose={() => undefined}
      />,
    );
    return { onConfirm, onRecheck };
  }

  it("明确拒绝：红色横幅替换黄色提醒，同一屏只一条", () => {
    sheet({ kind: "rejected", message: "你没有权限删除这条记录。" });
    expect(screen.queryByText("手动改过的内容会丢掉")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("没有删除你没有权限删除这条记录。");
  });

  it("重新读取后记录还在：再删除一次，先不删除照常", async () => {
    const { onConfirm } = sheet({ kind: "still_there" });
    expect(screen.getByRole("alert").textContent).toBe("没有删除成功这条记录还在，请再删除一次。");
    await userEvent.click(screen.getByRole("button", { name: "再删除一次" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "先不删除" })).toBeTruthy();
  });

  it.each([
    ["network", "连接不上，请检查网络后重新确认。"],
    ["timeout", "连接超时，请重新确认。"],
    ["server", "服务暂时不可用，请稍后再试。"],
  ] as const)("重新读取也失败（%s）：重新确认只重新读取，没有先不删除", async (cause, text) => {
    const { onConfirm, onRecheck } = sheet({ kind: "unknown", cause });
    expect(screen.getByRole("alert").textContent).toBe(`没能确认是否删除成功${text}`);
    await userEvent.click(screen.getByRole("button", { name: "重新确认" }));
    expect(onRecheck).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "先不删除" })).toBeNull();
  });

  it("查询期间主按钮是“正在确认…”", () => {
    sheet({ kind: "still_there" }, "checking");
    expect(screen.getByRole("button", { name: "正在确认…" }).getAttribute("aria-busy")).toBe(
      "true",
    );
  });
});

describe("retryUnclearReason", () => {
  it("按第一次失败的原因和能否读到状态选原因句", () => {
    expect(retryUnclearReason("network", true)).toBe(
      "没能开始整理。连接不上，请检查网络后再试一次。",
    );
    expect(retryUnclearReason("timeout", true)).toBe("没能开始整理。连接超时，请再试一次。");
    expect(retryUnclearReason("server", false)).toBe(
      "没能确认有没有开始整理。服务暂时不可用，请稍后再试。",
    );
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

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrialState } from "./use-mic-trial";

/*
 * EA-21 上手引导的两步（样稿 13，states.md §7）：什么时候有第 1 步、每一格的按钮和文字、
 * 只有第 2 步的按钮才算“离开引导”。试录本身换成替身（真实行为在 use-mic-trial.test.tsx）。
 */

let exhibitions: object[] = [];
// 当前展会：null 表示团队里没有展会，或者有展会但还没选出当前展会。
let current: object | null = null;
vi.mock("../shell/shell-provider", () => ({ useShell: () => ({ exhibitions, current }) }));

let trial: TrialState = { phase: "idle" };
const start = vi.fn();
const cancel = vi.fn();
vi.mock("./use-mic-trial", () => ({ useMicTrial: () => ({ state: trial, start, cancel }) }));

// 第 1 步的提交过程和新建展会页共用（exhibition-editor.test.tsx 测它）；这里只要拿到“建好以后”的回调。
let created: () => void = () => undefined;
let receipt = { busy: false, unknown: false, problem: null as null, phase: "idle" };
vi.mock("../exhibitions/exhibition-editor", () => ({
  FORM_ID: "exhibition-form",
  useCreateExhibition: (after: () => void) => {
    created = after;
    return {
      receipt,
      submit: vi.fn(),
      recheck: vi.fn(),
      label: (idle: string) => (receipt.busy ? "正在创建" : idle),
    };
  },
}));
const { Onboarding } = await import("./onboarding");

const FAIR = { id: "fair-1", name: "法兰克福春季家居展" };
const onLeave = vi.fn();
const button = (name: string) => screen.getByRole("button", { name });
const buttons = () => screen.getAllByRole("button").map((item) => item.textContent);

beforeEach(() => {
  exhibitions = [];
  current = null;
  trial = { phase: "idle" };
  receipt = { busy: false, unknown: false, problem: null, phase: "idle" };
  start.mockClear();
  cancel.mockClear();
  onLeave.mockClear();
});
afterEach(cleanup);

describe("第 1 步 · 建展会", () => {
  it("团队里还没有展会：进度 1 / 2、新建展会的表单、两个按钮", () => {
    render(<Onboarding onLeave={onLeave} />);
    expect(screen.getByRole("group", { name: "第 1 步，共 2 步" }).textContent).toBe("1 / 2");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("先建你要去的展会");
    expect(screen.getByText("记下的客户都归到这个展会。之后可以再建。")).toBeTruthy();
    for (const label of ["展会名称", "开始日期", "结束日期", "展会时区", "默认负责人"])
      expect(screen.getByLabelText(label)).toBeTruthy();
    expect(buttons()).toEqual(["下一步：试录 10 秒", "先跳过"]);
  });

  it("先跳过：不建展会，进第 2 步（2 / 2），不算离开引导", () => {
    render(<Onboarding onLeave={onLeave} />);
    fireEvent.click(button("先跳过"));
    expect(screen.getByRole("group", { name: "第 2 步，共 2 步" }).textContent).toBe("2 / 2");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("试录 10 秒");
    expect(document.activeElement).toBe(screen.getByRole("heading", { level: 1 }));
    expect(onLeave).not.toHaveBeenCalled();
  });

  it("保存成功后进第 2 步，进度仍是 2 / 2，不去首页", () => {
    const view = render(<Onboarding onLeave={onLeave} />);
    // 建好以后外壳里就有展会了，然后提交过程调用“建好以后”的回调。
    exhibitions = [FAIR];
    current = FAIR;
    act(() => created());
    view.rerender(<Onboarding onLeave={onLeave} />);
    expect(screen.getByRole("group", { name: "第 2 步，共 2 步" })).toBeTruthy();
    expect(buttons()).toEqual(["开始试录", "先跳过"]);
    expect(onLeave).not.toHaveBeenCalled();
  });

  it("第 1 步刚建好的展会就是当前展会：试录结果照常写“开始记录客户”", () => {
    const view = render(<Onboarding onLeave={onLeave} />);
    exhibitions = [FAIR];
    current = FAIR;
    act(() => created());
    trial = { phase: "result", result: "ok" };
    view.rerender(<Onboarding onLeave={onLeave} />);
    expect(buttons()).toEqual(["开始记录客户", "再试一次"]);
  });

  it("保存中：主按钮“正在创建”，“先跳过”点不动", () => {
    receipt = { ...receipt, busy: true, phase: "saving" };
    render(<Onboarding onLeave={onLeave} />);
    expect(button("正在创建").getAttribute("aria-busy")).toBe("true");
    expect((button("先跳过") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button("先跳过"));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("先建你要去的展会");
  });
});

describe("第 2 步 · 试录", () => {
  const SAFE = "只检查麦克风，这段不会保存，也不会上传。";
  function show(state: TrialState, withExhibition = true) {
    exhibitions = withExhibition ? [FAIR] : [];
    current = withExhibition ? FAIR : null;
    trial = state;
    render(<Onboarding onLeave={onLeave} />);
    // 没有展会时引导从第 1 步开始：跳过它。
    if (!withExhibition) fireEvent.click(button("先跳过"));
  }

  it("团队里已经有展会：只有试录这一步，不显示进度，不出现建展会", () => {
    show({ phase: "idle" });
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("试录 10 秒");
    expect(screen.queryByLabelText("展会名称")).toBeNull();
  });

  it("开始前：说明、不保存的那一句、权限小字；必须点“开始试录”才开始", () => {
    show({ phase: "idle" });
    expect(screen.getByText("点“开始试录”后随便说一句话，10 秒后自动结束。")).toBeTruthy();
    expect(screen.getByText(SAFE)).toBeTruthy();
    expect(screen.getByText("浏览器问能不能用麦克风时，请选“允许”。")).toBeTruthy();
    expect(buttons()).toEqual(["开始试录", "先跳过"]);
    expect(start).not.toHaveBeenCalled();
    fireEvent.click(button("开始试录"));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("试录中：倒计时、电平条、主按钮“正在试录”点不动；读屏只播报一次“正在试录”", () => {
    show({ phase: "listening", secondsLeft: 7, level: 0.62 });
    expect(screen.getByText(SAFE)).toBeTruthy();
    const status = screen.getByRole("status");
    expect(status.querySelector(".sr-only")?.textContent).toBe("正在试录");
    expect(status.textContent).toContain("7秒");
    // 倒计时、电平条和那句话都不给读屏：不逐秒读。
    const spoken = [...status.querySelectorAll("*")].filter(
      (node) => !node.closest("[aria-hidden]") && !node.children.length,
    );
    expect(spoken.map((node) => node.textContent)).toEqual(["正在试录"]);
    expect(status.querySelector<HTMLElement>("[style]")?.style.width).toBe("62%");
    expect(status.querySelector("h2")).toBeNull();
    expect(buttons()).toEqual(["正在试录", "先跳过"]);
    fireEvent.click(button("正在试录"));
    expect(start).not.toHaveBeenCalled();
  });

  it("试录中点“先跳过”：先停下再离开", () => {
    show({ phase: "listening", secondsLeft: 7, level: 0 });
    fireEvent.click(button("先跳过"));
    expect(cancel).toHaveBeenCalled();
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "ok",
      "麦克风能用，声音收到了。",
      "在展位上也这样说就行：公司和人、要什么、数量价格、下一步。",
      ["开始记录客户", "再试一次"],
    ],
    [
      "silent",
      "没听到声音",
      "请靠近手机说话，或检查是否连着耳机。",
      ["再试一次", "先跳过，用打字记录"],
    ],
    [
      "denied",
      "浏览器不让用麦克风",
      "可以先打字。要录音，请在浏览器的网站设置里允许使用麦克风，再点“再试一次”。",
      ["再试一次", "先跳过，用打字记录"],
    ],
    [
      "missing",
      "没有找到麦克风",
      "请连接设备后再试一次，也可以先打字。",
      ["再试一次", "先跳过，用打字记录"],
    ],
    [
      "busy",
      "麦克风暂时用不了",
      "请关闭占用麦克风的应用后再试一次，也可以先打字。",
      ["再试一次", "先跳过，用打字记录"],
    ],
    ["other", "没能开始录音", "请再试一次，也可以先打字。", ["再试一次", "先跳过，用打字记录"]],
    [
      "unmeasurable",
      "麦克风已经允许",
      "这台手机显示不了音量，没法检查声音。可以直接开始记录。",
      ["开始记录客户"],
    ],
  ] as const)("结果 %s：标题、正文和按钮", (result, title, body, labels) => {
    show({ phase: "result", result });
    const status = screen.getByRole("status");
    expect(status.querySelector("h2")?.textContent).toBe(title);
    expect(status.querySelector("p")?.textContent).toBe(body);
    expect(screen.getByText(SAFE)).toBeTruthy();
    expect(buttons()).toEqual(labels);
    // 结果里没有电平条。
    expect(status.querySelector("[style]")).toBeNull();
  });

  it.each([
    ["ok", ["完成", "再试一次"]],
    ["silent", ["再试一次", "先跳过"]],
    ["denied", ["再试一次", "先跳过"]],
    ["missing", ["再试一次", "先跳过"]],
    ["busy", ["再试一次", "先跳过"]],
    ["other", ["再试一次", "先跳过"]],
    ["unmeasurable", ["完成"]],
  ] as const)("团队里还没有展会时 %s 的按钮换说法", (result, labels) => {
    show({ phase: "result", result }, false);
    expect(buttons()).toEqual(labels);
  });

  describe("有展会但没有当前展会（被邀请的成员从没打开过展会，展会还没开始）", () => {
    function showWithoutCurrent(state: TrialState) {
      exhibitions = [FAIR];
      current = null;
      trial = state;
      render(<Onboarding onLeave={onLeave} />);
    }

    it("只有试录一步，不出现建展会", () => {
      showWithoutCurrent({ phase: "idle" });
      expect(screen.queryByRole("group")).toBeNull();
      expect(screen.queryByLabelText("展会名称")).toBeNull();
      expect(buttons()).toEqual(["开始试录", "先跳过"]);
    });

    it.each([
      ["ok", ["完成", "再试一次"]],
      ["silent", ["再试一次", "先跳过"]],
      ["denied", ["再试一次", "先跳过"]],
      ["missing", ["再试一次", "先跳过"]],
      ["busy", ["再试一次", "先跳过"]],
      ["other", ["再试一次", "先跳过"]],
      ["unmeasurable", ["完成"]],
    ] as const)("%s：按钮和没有展会时一样，不承诺马上能记录", (result, labels) => {
      showWithoutCurrent({ phase: "result", result });
      expect(buttons()).toEqual(labels);
    });

    it("标题和结果句不变；“量不了音量”只留第一句", () => {
      showWithoutCurrent({ phase: "result", result: "ok" });
      const status = screen.getByRole("status");
      expect(status.querySelector("h2")?.textContent).toBe("麦克风能用，声音收到了。");
      expect(status.querySelector("p")?.textContent).toBe(
        "在展位上也这样说就行：公司和人、要什么、数量价格、下一步。",
      );
      cleanup();
      showWithoutCurrent({ phase: "result", result: "unmeasurable" });
      expect(screen.getByRole("status").querySelector("p")?.textContent).toBe(
        "这台手机显示不了音量，没法检查声音。",
      );
    });

    it("“完成”照样算离开引导", () => {
      showWithoutCurrent({ phase: "result", result: "ok" });
      fireEvent.click(button("完成"));
      expect(onLeave).toHaveBeenCalledTimes(1);
    });
  });

  it("团队里还没有展会时“量不了音量”只留第一句", () => {
    show({ phase: "result", result: "unmeasurable" }, false);
    expect(screen.getByRole("status").querySelector("p")?.textContent).toBe(
      "这台手机显示不了音量，没法检查声音。",
    );
  });

  it.each([
    ["ok", "开始记录客户"],
    ["unmeasurable", "开始记录客户"],
    ["silent", "先跳过，用打字记录"],
    ["denied", "先跳过，用打字记录"],
  ] as const)("%s 时点“%s”：离开引导", (result, label) => {
    show({ phase: "result", result });
    fireEvent.click(button(label));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it("开始前点“先跳过”：离开引导", () => {
    show({ phase: "idle" });
    fireEvent.click(button("先跳过"));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it("“再试一次”直接开始新的一次，不算离开", () => {
    show({ phase: "result", result: "silent" });
    fireEvent.click(button("再试一次"));
    expect(start).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });
});

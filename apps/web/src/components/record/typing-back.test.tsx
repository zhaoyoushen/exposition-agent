/**
 * 打字屏的浏览器后退（EA-DEVICE-06）：真的 `CaptureFlow`、外壳的打字屏和历史记录（jsdom），手机存储是替身。
 * jsdom 在放新记录时会丢掉还没执行的后退，演不出“退掉旧的”和“再放新的”撞在一起，所以那两处直接看有没有
 * 调用过 `history.back()`；真浏览器见 tests/ea08-typing-back.spec.ts。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetUnsaved, holdUnsaved } from "@/lib/local-queue/unsaved-capture";
import type { CaptureContext, LocalItem } from "@/lib/local-queue/types";
import { onStay, stayLeaving } from "../ui/use-stay-on-back";

const CONTEXT = {
  ownerUserId: "alice",
  teamId: "team-a",
  membershipEpoch: "e1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
  captureGroupId: null,
} as unknown as CaptureContext;
const saveTyped = vi.fn();
const replaceWithText = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/opener",
}));
vi.mock("../device/device-queue", () => ({
  useDeviceQueue: () => ({
    items: [],
    online: false,
    captureContext: () => CONTEXT,
    kick: vi.fn(),
    saveTyped,
    replaceWithText,
  }),
}));

const { CaptureFlow } = await import("./capture-flow");
const { UnsavedCaptureHost } = await import("./unsaved-capture-host");

const settle = (ms = 60) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const box = () => screen.queryByLabelText<HTMLTextAreaElement>("记录内容");
const panel = () => document.querySelector("dialog[open]");
const tap = (name: string) => fireEvent.click(screen.getByText(name, { selector: "button" }));
const write = (value: string) => fireEvent.change(box()!, { target: { value } });
async function back() {
  window.history.back();
  await settle();
}

const onDone = vi.fn();
function Opener({ replaces }: { replaces?: LocalItem }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>打开</button>
      <CaptureFlow
        mode={open ? "text" : null}
        target={{ kind: "inbox" }}
        exhibitionName="展会"
        userId="alice"
        dataFlow={null}
        online={false}
        replaces={replaces}
        onDone={(done) => {
          onDone(done);
          setOpen(false);
        }}
      />
      <UnsavedCaptureHost userId="alice" />
    </>
  );
}

async function open(ui = <Opener />) {
  const view = render(ui);
  tap("打开");
  await settle();
  expect(box()).not.toBeNull();
  return view;
}

/** 打字屏关了，停在打开它的那一页；再后退一次正好到前一页，历史里没有多出一条。 */
async function expectBackAtOpener() {
  await settle();
  expect(box()).toBeNull();
  expect(panel()).toBeNull();
  expect(window.location.pathname).toBe("/opener");
  expect(onStay()).toBe(false);
  expect(stayLeaving()).toBeNull();
  await back();
  expect(window.location.pathname).toBe("/previous");
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  for (const mock of [onDone, saveTyped, replaceWithText]) mock.mockReset();
  window.history.pushState(null, "", "/previous");
  window.history.pushState(null, "", "/opener");
});
afterEach(async () => {
  forgetUnsaved();
  cleanup();
  await settle();
  vi.restoreAllMocks();
});

it("没有字：后退只关掉打字屏，不问；再后退一次才到前一页", async () => {
  await open();
  write("  ");
  await back();
  expect(onDone).toHaveBeenCalledExactlyOnceWith({ kind: "cancelled" });
  await expectBackAtOpener();
});

it.each([
  ["打字记录", undefined],
  ["改为打字", { id: "old", target: { kind: "inbox" } } as LocalItem],
])(
  "%s 有字：后退先问，面板开着再后退也不走；继续写以后字和光标都在，再后退再问",
  async (_, old) => {
    await open(<Opener replaces={old} />);
    write("Marco 200");
    box()!.setSelectionRange(3, 3);
    await back();
    expect(panel()?.textContent).toContain("放弃这段文字？");
    await back();
    expect(panel()?.textContent).toContain("放弃这段文字？");
    tap("继续写");
    expect(panel()).toBeNull();
    expect(box()?.value).toBe("Marco 200");
    expect(document.activeElement).toBe(box());
    expect(box()!.selectionStart).toBe(3);
    await back();
    expect(panel()?.textContent).toContain("放弃这段文字？");
    expect(onDone).not.toHaveBeenCalled();
  },
);

it("连按两次后退也只是问", async () => {
  await open();
  write("Marco");
  window.history.back();
  await act(() => new Promise((resolve) => setTimeout(resolve, 5)));
  window.history.back();
  await settle(100);
  expect(window.location.pathname).toBe("/opener");
  expect(panel()?.textContent).toContain("放弃这段文字？");
});

it.each(["后退", "✕"])("按%s以后放弃：停在打开它的那一页，再后退一次到前一页", async (way) => {
  await open();
  write("Marco");
  if (way === "✕") tap("✕");
  else await back();
  tap("放弃");
  // 外壳去登录页之前要能知道还有一次后退没到，所以是同步放开的。
  expect(stayLeaving()).not.toBeNull();
  await expectBackAtOpener();
});

it("正在存：后退什么都不做；存下以后不问也不回到打字屏", async () => {
  let saved!: (item: unknown) => void;
  saveTyped.mockReturnValue(new Promise((resolve) => (saved = resolve)));
  await open();
  write("Marco");
  tap("存下来");
  await back();
  expect(panel()).toBeNull();
  expect(box()?.value).toBe("Marco");
  await act(async () => saved({ id: "new" }));
  expect(onDone).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "saved" }));
  await expectBackAtOpener();
});

it("没存成，交给外壳接着显示：中间一次后退都没有，历史里还是只多一条", async () => {
  saveTyped.mockRejectedValue(new Error("满了"));
  await open();
  write("Marco");
  const goBack = vi.spyOn(window.history, "back");
  const push = vi.spyOn(window.history, "pushState");
  tap("存下来");
  await screen.findByRole("alert");
  await settle();
  expect(goBack).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
  expect(box()?.value).toBe("Marco");
  await back();
  expect(panel()?.textContent).toContain("放弃这段文字？");
  tap("放弃");
  await expectBackAtOpener();
});

it("开发模式（StrictMode）：打开时只放一条、不后退，所以不会自己关掉；后退照样先问", async () => {
  const goBack = vi.spyOn(window.history, "back");
  const push = vi.spyOn(window.history, "pushState");
  await open(
    <StrictMode>
      <Opener />
    </StrictMode>,
  );
  expect(goBack).not.toHaveBeenCalled();
  expect(push).toHaveBeenCalledOnce();
  expect(onDone).not.toHaveBeenCalled();
  write("Marco");
  await back();
  expect(panel()?.textContent).toContain("放弃这段文字？");
});

it("外壳里正盖着没存进手机的内容：后退归它管，下面的打字屏不关也不问", async () => {
  await open();
  const below = box()!;
  act(() =>
    holdUnsaved({
      kind: "voice",
      context: CONTEXT,
      path: "/opener",
      exhibitionName: "展会",
      draftId: null,
      firstSavedAt: 0,
      audio: new Blob(["a"]),
      durationMs: 1000,
      interrupted: false,
      typed: null,
    }),
  );
  await settle();
  await back(); // 没有字：不能被关掉
  expect(below.isConnected).toBe(true);
  write("Marco");
  await back(); // 有字：不能在外壳的面板上再叠一个
  expect(document.querySelectorAll("dialog[open]")).toHaveLength(1);
  expect(panel()?.textContent).toContain("这段录音没存进手机");
  expect(onDone).not.toHaveBeenCalled();
});

it("应用自己离开（换账号、退出）：面板跟着打字屏一起没有，不拦，也同步放开", async () => {
  const view = await open();
  write("Marco");
  await back();
  expect(panel()).not.toBeNull();
  view.unmount();
  expect(panel()).toBeNull();
  expect(stayLeaving()).not.toBeNull();
  await waitFor(() => expect(stayLeaving()).toBeNull());
  expect(onStay()).toBe(false);
  expect(onDone).not.toHaveBeenCalled();
});

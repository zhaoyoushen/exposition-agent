/** 录音屏在麦克风打开之前被离开（EA-DEVICE-05）：真的 `CaptureFlow` 和 `useRecorder`，麦克风是替身。 */
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CaptureFlow } from "./capture-flow";

const CONTEXT = { ownerUserId: "alice", exhibitionId: "fair-1", target: { kind: "inbox" } };
vi.mock("../device/device-queue", () => ({
  useDeviceQueue: () => ({ items: [], captureContext: () => CONTEXT, kick: vi.fn() }),
}));

const made = vi.fn();
class FakeRecorder {
  static isTypeSupported = () => true;
  state = "inactive";
  mimeType = "audio/mp4";
  constructor() {
    made();
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
  }
}

const track = { stop: vi.fn(), readyState: "live" };
let answer: () => Promise<void>;
const getUserMedia = vi.fn();
const onDone = vi.fn();

beforeEach(() => {
  // jsdom 没有 <dialog> 的打开和关闭。
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  for (const mock of [made, track.stop, onDone]) mock.mockReset();
  getUserMedia.mockReset().mockImplementation(
    () =>
      new Promise((resolve) => {
        answer = () =>
          act(async () => resolve({ getTracks: () => [track], getAudioTracks: () => [track] }));
      }),
  );
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

/** 打开录音屏（开发模式那样挂载两遍），停在等麦克风的时候。 */
async function open() {
  const view = render(
    <StrictMode>
      <CaptureFlow
        mode="voice"
        target={{ kind: "inbox" }}
        exhibitionName="春季家居展"
        userId="alice"
        dataFlow={null}
        online
        onDone={onDone}
      />
    </StrictMode>,
  );
  // 录音前的说明只在第一次出现；看过的直接进录音屏。
  await waitFor(() => screen.getByRole("button", { name: /知道了，开始录音|请稍候/ }));
  const accept = screen.queryByRole("button", { name: "知道了，开始录音" });
  if (accept) await userEvent.click(accept);
  await screen.findByRole("button", { name: "请稍候" });
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  return view;
}

it("等麦克风时切到后台：麦克风关掉，录音屏退出", async () => {
  await open();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(made).not.toHaveBeenCalled();
  expect(onDone.mock.calls).toEqual([[{ kind: "cancelled" }]]);
});

it("等麦克风时按后退（这一页卸载）：麦克风关掉，不录音", async () => {
  const { unmount } = await open();
  unmount();
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(made).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
});

it("等麦克风时放弃这段录音：麦克风关掉，只退出一次", async () => {
  await open();
  await userEvent.click(screen.getByRole("button", { name: "放弃这段录音" }));
  const buttons = await screen.findAllByRole("button", { name: "放弃这段录音" });
  await userEvent.click(buttons[buttons.length - 1]);
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(made).not.toHaveBeenCalled();
  expect(onDone.mock.calls).toEqual([[{ kind: "cancelled" }]]);
});

it("开发模式挂载两遍：麦克风打开后照常录音", async () => {
  await open();
  await answer();
  expect(made).toHaveBeenCalledTimes(1);
  expect((screen.getByRole("button", { name: "说完了" }) as HTMLButtonElement).disabled).toBe(
    false,
  );
  expect(track.stop).not.toHaveBeenCalled();
});

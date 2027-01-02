/** 录音屏被离开、没录到声音（EA-DEVICE-05）：真的 `CaptureFlow` 和 `useRecorder`，麦克风是替身。 */
import "fake-indexeddb/auto";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { IDBFactory } from "fake-indexeddb";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { showFlashNotice, takeFlashNotice } from "@/lib/flash-notice";
import { resetDatabaseForTests } from "@/lib/local-queue/db";
import { listItems, readAudio } from "@/lib/local-queue/store";
import { FlashNotice } from "../shell/flash-notice";
import { CaptureFlow, NOT_RECORDED_TEXT } from "./capture-flow";
import { AUDIO, WebkitRecorder, WebkitStream } from "./fake-webkit-recorder";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const CONTEXT = {
  ownerUserId: "alice",
  teamId: "team-a",
  membershipEpoch: "e1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
};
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

beforeEach(async () => {
  takeFlashNotice();
  await resetDatabaseForTests();
  vi.stubGlobal("indexedDB", new IDBFactory());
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
  const view = await openUntil("请稍候");
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  return view;
}

async function openUntil(button: string) {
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
  await waitFor(() => screen.getByRole("button", { name: /知道了，开始录音|请稍候|说完了/ }));
  const accept = screen.queryByRole("button", { name: "知道了，开始录音" });
  if (accept) await userEvent.click(accept);
  await screen.findByRole("button", { name: button });
  return view;
}

it("等麦克风时切到后台：麦克风关掉，录音屏退出", async () => {
  await open();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  act(() => void document.dispatchEvent(new Event("visibilitychange")));
  await answer();
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(made).not.toHaveBeenCalled();
  expect(onDone.mock.calls).toEqual([[{ kind: "not_recorded", why: "not_started" }]]);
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

/** 在照 WebKit 行为做的录音器上录着，麦克风可以先被系统关掉。 */
async function recordingOnWebkit() {
  const stream = new WebkitStream();
  vi.stubGlobal("MediaRecorder", WebkitRecorder);
  getUserMedia.mockResolvedValue(stream);
  const view = await openUntil("说完了");
  return { ...view, track: stream.track };
}

it("录音中按后退（这一页卸载）：录音存下，不说没录到", async () => {
  const { unmount, track } = await recordingOnWebkit();
  unmount();
  await waitFor(async () => expect(await listItems("alice")).toHaveLength(1));
  const [item] = await listItems("alice");
  expect((await readAudio(item))!.size).toBe(AUDIO.length);
  expect(track.readyState).toBe("ended");
  expect(takeFlashNotice()).toBeNull();
});

it("没录到声音、录音屏还在：只由这一页自己说，外壳的提示条不说", async () => {
  const { track } = await recordingOnWebkit();
  act(() => track.endedBySystem());
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(onDone.mock.calls).toEqual([[{ kind: "not_recorded", why: "empty" }]]);
  expect(takeFlashNotice()).toBeNull();
  expect(await listItems("alice")).toEqual([]);
});

it("离开以后才知道没录到：外壳的提示条说一次；开始新录音时它消失，别的提示条不受影响", async () => {
  const { track, unmount } = await recordingOnWebkit();
  act(() => track.endedBySystem());
  unmount();
  const first = render(<FlashNotice />);
  await screen.findByText(NOT_RECORDED_TEXT.empty);
  expect(screen.getAllByRole("status")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "知道了" })).toBeTruthy();
  expect(onDone).not.toHaveBeenCalled();

  getUserMedia.mockResolvedValue(new WebkitStream());
  const again = await openUntil("说完了");
  // 提示条和录音屏在这里是两个 React 根，先后差一点，所以要等。
  await waitFor(() => expect(screen.queryByText(NOT_RECORDED_TEXT.empty)).toBeNull());
  again.unmount();
  first.unmount();

  render(<FlashNotice />);
  act(() => showFlashNotice("密码已经改好"));
  await openUntil("说完了");
  expect(screen.getByText("密码已经改好")).toBeTruthy();
});

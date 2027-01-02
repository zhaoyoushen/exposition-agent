/** 客户详情“补充一条”的提示条（EA-DEVICE-05）：没录到时不自动消失。录音和外壳状态是替身。 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setFlashNotice, takeFlashNotice } from "@/lib/flash-notice";
import { NOT_RECORDED_NOTICE, type CaptureDone } from "../record/capture-flow";

vi.mock("../shell/shell-provider", () => ({ useShell: () => ({ me: { user_id: "user-1" } }) }));
vi.mock("../device/device-queue", () => ({
  useDeviceQueue: () => ({ items: [], online: true, inFlight: null }),
}));
let done: (result: CaptureDone) => void;
vi.mock("../record/capture-flow", async (original) => ({
  ...(await original<typeof import("../record/capture-flow")>()),
  CaptureFlow: (props: { onDone: typeof done }) => {
    done = props.onDone;
    return null;
  },
}));
const { LeadAppend, LeadAppendLayer, useLeadAppend } = await import("./lead-append");

/** 和客户页一样：状态在外面，按钮和采集界面各是一块。 */
function Harness() {
  const append = useLeadAppend({ leadId: "lead-1", onUploaded: () => undefined });
  return (
    <>
      <LeadAppend append={append} blocked={false} />
      <LeadAppendLayer
        append={append}
        leadId="lead-1"
        conversationId="c-1"
        leadName="Casa Brisa"
        exhibitionName="春季家居展"
      />
    </>
  );
}

const EMPTY = "刚才那段没录到，没有存下。请再录一次，或打字记录。";
const SAVED = "已存到手机，联网后自动补充给这位客户。";
const finish = (result: CaptureDone) => act(async () => done(result));
const saved = { kind: "saved", item: {} as never, interrupted: false, durationMs: null } as const;
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const tap = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  vi.useFakeTimers();
  render(<Harness />);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it.each([
  ["empty", EMPTY],
  ["not_started", "没能开始录音。请再试一次，也可以先打字。"],
] as const)("%s：不自动消失，不怪麦克风权限；点“知道了”消失", async (why, text) => {
  await finish({ kind: "not_recorded", why });
  await pass(10_000);
  expect(screen.getByText(text)).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  tap("知道了");
  expect(screen.queryByText(text)).toBeNull();
});

it("开始新录音：消失", async () => {
  await finish({ kind: "not_recorded", why: "empty" });
  tap("录音");
  expect(screen.queryByText(EMPTY)).toBeNull();
});

it("之后存下了一条：换成“已存到手机”，照旧 4 秒消失", async () => {
  await finish({ kind: "not_recorded", why: "empty" });
  setFlashNotice({ key: NOT_RECORDED_NOTICE, text: EMPTY });
  await finish({ kind: "cancelled" }); // 没存成：都还在
  expect(screen.getByText(EMPTY)).toBeTruthy();
  await finish(saved);
  expect(takeFlashNotice()).toBeNull();
  expect(screen.queryByText(EMPTY)).toBeNull();
  expect(screen.getByText(SAVED)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "知道了" })).toBeNull();
  await pass(4_100);
  expect(screen.queryByText(SAVED)).toBeNull();
});

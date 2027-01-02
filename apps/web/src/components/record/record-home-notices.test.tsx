import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFlashNotice, takeFlashNotice } from "@/lib/flash-notice";
import { customerOpen } from "@/lib/local-queue/unsaved-capture";
import { NOT_RECORDED_NOTICE, type CaptureDone, type CaptureMode } from "./capture-flow";
import type { SavedCard } from "./card-capture";

/*
 * 记录首页底部的两条提示（Designer 2027-01-01，EA-M1A-04）：登录恢复后可能要请用户选展会，首页换成
 * “先选一个展会”，提示不能跟着没。录音、名片和外壳状态是替身；首页和“先选一个展会”是真的。
 */
const fair = (id: string, name: string) => ({ id, name, timezone: "Europe/Berlin" });
const ENDED = fair("fair-old", "昨天结束的展");
const TODAY = fair("fair-today", "今天的展");
let current: typeof ENDED | null;
let recovered: number | null;
const clearRecovered = vi.fn(() => void (recovered = null));
vi.mock("../shell/shell-provider", () => ({
  useShell: () => ({
    status: "ready",
    error: "",
    me: { user_id: "user-1", data_flow: { card: { recipient: "own_server" } } },
    exhibitions: [ENDED, TODAY],
    current,
    counts: null,
    offline: false,
    setSwitcherOpen: () => undefined,
  }),
}));
vi.mock("../device/device-queue", () => ({
  useDeviceQueue: () => ({
    items: [],
    online: true,
    inFlight: null,
    ready: true,
    unavailable: false,
    recovered,
    clearRecovered,
  }),
}));
vi.mock("./home-tips", () => ({ HomeTips: () => null }));
let done: (result: CaptureDone) => void;
let mode: CaptureMode | null;
vi.mock("./capture-flow", async (original) => ({
  ...(await original<typeof import("./capture-flow")>()),
  CaptureFlow: (props: { mode: CaptureMode | null; onDone: typeof done }) => {
    done = props.onDone;
    mode = props.mode;
    return null;
  },
}));
let cardSaved: (card: SavedCard) => void;
vi.mock("./card-capture", () => ({
  CardCapture: (props: { onSaved: typeof cardSaved }) => {
    cardSaved = props.onSaved;
    return null;
  },
  CardSavedPage: ({ onVoice, onLeave }: { onVoice: () => void; onLeave: () => void }) => (
    <>
      <button onClick={onVoice}>说说需求</button>
      <button onClick={onLeave}>先这样</button>
    </>
  ),
}));
vi.mock("@/lib/local-queue/store", () => ({
  getMeta: async () => null,
  setMeta: async () => undefined,
}));
const { RecordHome } = await import("./record-home");

const SAVED = "已存到手机，可以接待下一位了。";
const CUT = "录音被打断，已存下 3 秒。";
let view: ReturnType<typeof render>;
// 时长单独放在一个不折行的元素里，所以按整条提示的文字找。
const notice = (text: string) =>
  screen.queryAllByRole("status").find((item) => item.textContent?.includes(text)) ?? null;
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const tap = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const show = (next: typeof current) => {
  current = next;
  view.rerender(<RecordHome />);
};
const save = (interrupted = false) =>
  act(async () =>
    done({ kind: "saved", item: {} as never, interrupted, durationMs: interrupted ? 3_000 : null }),
  );
const openCard = () =>
  act(async () => cardSaved({ item: { id: "card-1" } } as unknown as SavedCard));

beforeEach(async () => {
  vi.useFakeTimers();
  current = ENDED;
  recovered = null;
  clearRecovered.mockClear();
  view = render(<RecordHome />);
  await pass(0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("已存到手机", () => {
  it("换成“先选一个展会”时还在，从存下算起一共 4 秒；选了展会也不再出现", async () => {
    await save();
    const shown = notice(SAVED);
    expect(shown).not.toBeNull();
    await pass(200);
    show(null);
    expect(screen.getByText("先选一个展会")).toBeTruthy();
    expect(notice(SAVED)).toBe(shown); // 同一个元素：没有重新出现，读屏也不会再读一遍
    await pass(3_700);
    expect(notice(SAVED)).toBe(shown);
    await pass(200);
    expect(notice(SAVED)).toBeNull();
    show(TODAY);
    expect(notice(SAVED)).toBeNull();
  });

  it("4 秒内就选好了展会：接着显示，不从头数", async () => {
    await save();
    await pass(1_000);
    show(null);
    await pass(1_000);
    show(TODAY);
    await pass(1_900);
    expect(notice(SAVED)).not.toBeNull();
    await pass(200);
    expect(notice(SAVED)).toBeNull();
  });

  it("4 秒内又存了一条：从后一条存下算起", async () => {
    await save();
    await pass(3_000);
    await save();
    await pass(3_900);
    expect(notice(SAVED)).not.toBeNull();
    await pass(200);
    expect(notice(SAVED)).toBeNull();
  });

  it("中间拍了名片：名片那一屏不显示；回来时已过 4 秒就不再出现", async () => {
    await save();
    await pass(1_000);
    await openCard();
    expect(notice(SAVED)).toBeNull();
    await pass(4_000);
    tap("先这样");
    expect(notice(SAVED)).toBeNull();
  });
});

describe("录音被打断", () => {
  it("换成“先选一个展会”、选完回到首页都还在；点“知道了”才消失", async () => {
    await save(true);
    show(null);
    await pass(10_000);
    expect(notice(CUT)).not.toBeNull();
    show(TODAY);
    await pass(10_000);
    expect(notice(CUT)).not.toBeNull();
    tap("知道了");
    expect(notice(CUT)).toBeNull();
  });

  it("在“先选一个展会”上点“知道了”：消失，选完也不再出现", async () => {
    await save(true);
    show(null);
    tap("知道了");
    expect(notice(CUT)).toBeNull();
    show(TODAY);
    expect(notice(CUT)).toBeNull();
  });

  it("选完展会以后开始新录音：消失", async () => {
    await save(true);
    show(null);
    show(TODAY);
    expect(notice(CUT)).not.toBeNull();
    tap(/说一位客户/);
    expect(mode).toBe("voice");
    expect(notice(CUT)).toBeNull();
  });

  it("从名片那一屏开始新录音：也消失，存下后是“已存到手机”", async () => {
    await save(true);
    await openCard();
    tap("说说需求");
    await save();
    expect(notice(CUT)).toBeNull();
    expect(notice(SAVED)).not.toBeNull();
  });

  it("离开记录首页再回来：没有了", async () => {
    await save(true);
    show(null);
    view.unmount();
    current = TODAY;
    view = render(<RecordHome />);
    expect(notice(CUT)).toBeNull();
  });

  it("上次的录音被打断，打开时就要选展会：也看得到", () => {
    recovered = 72_000;
    show(null);
    expect(notice("上次的录音被打断，已存下 1 分 12 秒。")).not.toBeNull();
    tap("知道了");
    expect(clearRecovered).toHaveBeenCalledOnce();
  });
});

describe("没录到、没能开始录", () => {
  const EMPTY = "刚才那段没录到，没有存下。请再录一次，或打字记录。";
  const fail = (why: "empty" | "not_started" = "empty") =>
    act(async () => done({ kind: "not_recorded", why }));

  it.each([
    ["empty", EMPTY],
    ["not_started", "没能开始录音。请再试一次，也可以先打字。"],
  ] as const)("%s：不自动消失，不说已存，也不说麦克风未授权；点“知道了”消失", async (why, text) => {
    await fail(why);
    await pass(10_000);
    expect(notice(text)).not.toBeNull();
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(notice(SAVED)).toBeNull();
    expect(screen.queryByText("麦克风未授权")).toBeNull();
    tap("知道了");
    expect(notice(text)).toBeNull();
  });

  it("开始新录音：消失", async () => {
    await fail();
    tap(/说一位客户/);
    expect(notice(EMPTY)).toBeNull();
  });

  it("“名片已存到手机”那一屏上：留在这一屏，提示照样显示", async () => {
    await openCard();
    tap("说说需求");
    await fail();
    expect(screen.getByRole("button", { name: "说说需求" })).toBeTruthy();
    expect(notice(EMPTY)).not.toBeNull();
  });

  it("照提示改为打字、存下了：换成“已存到手机”", async () => {
    await fail();
    await save();
    expect(notice(EMPTY)).toBeNull();
    expect(notice(SAVED)).not.toBeNull();
  });

  it("又录了一条但被打断：换成“录音被打断”", async () => {
    await fail("not_started");
    await save(true);
    expect(screen.getAllByRole("status")).toHaveLength(1);
    expect(notice(CUT)).not.toBeNull();
  });

  it("拍了名片：只去掉它，外壳里等着的那一条也清掉", async () => {
    await fail();
    setFlashNotice({ key: NOT_RECORDED_NOTICE, text: EMPTY });
    await openCard();
    expect(screen.queryAllByRole("status")).toHaveLength(0);
    expect(takeFlashNotice()).toBeNull();
  });

  it("打了字但没存成（或没存就关了）：还在", async () => {
    await fail();
    await act(async () => done({ kind: "cancelled" }));
    expect(notice(EMPTY)).not.toBeNull();
  });
});

it("换成另一个展会：两条提示都不受影响", async () => {
  await save();
  show(TODAY);
  expect(notice(SAVED)).not.toBeNull();
  await save(true);
  show(ENDED);
  expect(notice(CUT)).not.toBeNull();
});

it("“名片已存到手机”开着时告诉外壳（先不换展会），离开以后放开", async () => {
  expect(customerOpen()).toBe(false);
  await openCard();
  expect(customerOpen()).toBe(true);
  tap("先这样");
  expect(customerOpen()).toBe(false);
});

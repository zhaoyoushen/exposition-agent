import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { onCountsChanged } from "@/lib/counts-changed";

/*
 * 首页“等你处理”、“全部待处理 N”和底部角标是同一个数（EA-FIX-01 第 4 条）。首页和底部导航都是真的，
 * 只替换外壳给的服务器数字和本机队列。
 */
const fair = { id: "fair-1", name: "法兰克福春季家居展", timezone: "Europe/Berlin" };
const failed = (id: string, exhibitionId = "fair-1") => ({
  id,
  exhibitionId,
  state: "transcribe_failed",
  captureKind: "voice",
  transcribeFailure: "failed",
  text: null,
  durationMs: 1000,
  firstSavedAt: new Date().toISOString(),
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
  attempts: 0,
  blocked: null,
});
let shell: Record<string, unknown>;
let items: unknown[];
vi.mock("next/navigation", () => ({ usePathname: () => "/record" }));
vi.mock("./shell-provider", () => ({ useShell: () => shell }));
vi.mock("../device/device-queue", () => ({
  useDeviceQueue: () => ({
    items,
    online: true,
    inFlight: null,
    recovered: null,
    ready: true,
    unavailable: false,
  }),
}));
vi.mock("./shell-gate", () => ({
  WithCurrentExhibition: ({ children }: { children: (value: typeof fair) => React.ReactNode }) =>
    children(fair),
}));
vi.mock("../record/capture-flow", () => ({ CaptureFlow: () => null }));
vi.mock("../record/card-capture", () => ({ CardCapture: () => null, CardSavedPage: () => null }));
vi.mock("../record/home-tips", () => ({ HomeTips: () => null }));
vi.mock("@/lib/local-queue/store", () => ({
  getMeta: async () => null,
  setMeta: async () => undefined,
}));
const { BottomNav } = await import("./bottom-nav");
const { RecordHome } = await import("../record/record-home");

const screenOf = () => (
  <>
    <RecordHome />
    <BottomNav />
  </>
);
const tile = (label: string) =>
  within(screen.getByLabelText("今天的数字")).getByText(label).previousElementSibling?.textContent;
const linkText = () => screen.getByRole("link", { name: /^全部待处理/ }).textContent;
const badge = () => screen.getByRole("link", { name: /^待处理/ }).textContent;

beforeEach(() => {
  shell = {
    me: { user_id: "user-1" },
    offline: false,
    current: fair,
    counts: { recorded_today: 8, needs_action: 4, confirmed: 2 },
  };
  items = [];
});
afterEach(cleanup);

it("服务器 4 条，手机上这个展会有 1 条需要重试（别的展会的不算）：三处都是 5", () => {
  items = [failed("1"), failed("2", "fair-2")];
  render(screenOf());
  expect(tile("今天已记")).toBe("8");
  expect(tile("等你处理")).toBe("5");
  expect(tile("已确认")).toBe("2");
  expect(linkText()).toBe("全部待处理 5");
  expect(badge()).toBe("5待处理，5 条");
});

it("手机上的那条不再是需要重试：三处一起变", () => {
  items = [failed("1")];
  const view = render(screenOf());
  items = [{ ...failed("1"), state: "saved" }];
  view.rerender(screenOf());
  expect([tile("等你处理"), linkText(), badge()]).toEqual(["4", "全部待处理 4", "4待处理，4 条"]);
});

it("还没读到（刚切换展会）：三个数字都是“—”，没有角标，本机的条数也先不写", () => {
  shell.counts = null;
  items = [failed("1")];
  render(screenOf());
  expect(["今天已记", "等你处理", "已确认"].map(tile)).toEqual(["—", "—", "—"]);
  expect(linkText()).toBe("全部待处理");
  expect(badge()).toBe("待处理");
});

it("打开首页通知一次重新读取，之后重画不再通知", () => {
  const heard = vi.fn();
  const stop = onCountsChanged(heard);
  const view = render(screenOf());
  view.rerender(screenOf());
  expect(heard.mock.calls).toEqual([["opened"]]);
  stop();
});

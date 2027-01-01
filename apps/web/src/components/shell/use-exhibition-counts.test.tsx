import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { countsChanged } from "@/lib/counts-changed";
import type { ExhibitionCounts } from "./use-exhibition-counts";

/* 首页三个数字和角标什么时候重新读取（EA-FIX-01，Designer 的 5 条规则）。接口是替身，定时器是假的。 */
type Call = {
  id: string;
  answer: (needsAction: number) => Promise<void>;
  fail: () => Promise<void>;
};
let calls: Call[];
const pending = (id: string) =>
  new Promise<ExhibitionCounts>((resolve, reject) => {
    calls.push({
      id,
      answer: (n) => act(async () => resolve({ recorded_today: n, needs_action: n, confirmed: n })),
      fail: () => act(async () => reject(new Error("offline"))),
    });
  });
const load = vi.fn(pending);
vi.mock("@/lib/api-client", () => ({
  apiRequest: (path: string) => load(/^\/exhibitions\/([^/]+)\/summary$/.exec(path)![1]),
}));
const { QUEUE_READ_GAP_MS, useExhibitionCounts } = await import("./use-exhibition-counts");
const mount = (id: string | null, offline = false) =>
  renderHook(
    (props: { id: string | null; offline: boolean }) =>
      useExhibitionCounts(props.id, props.offline),
    { initialProps: { id, offline } },
  );
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const fire = (target: EventTarget, name: string) =>
  act(async () => void target.dispatchEvent(new Event(name)));
const tell = (change: Parameters<typeof countsChanged>[0]) =>
  act(async () => countsChanged(change));
function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  return fire(document, "visibilitychange");
}

beforeEach(async () => {
  vi.useFakeTimers();
  calls = [];
  load.mockReset();
  load.mockImplementation(pending);
  await setVisibility("visible");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("还没有当前展会时不读；一读到当前展会就马上读，不等 60 秒", async () => {
  const view = mount(null);
  expect(calls).toHaveLength(0);
  view.rerender({ id: "a", offline: false });
  expect(calls.map((call) => call.id)).toEqual(["a"]);
  expect(view.result.current).toBeNull();
  await calls[0].answer(3);
  expect(view.result.current?.needs_action).toBe(3);
});

it("原有的时机还在：回到前台、获得焦点、每 60 秒；在后台不读，卸载后停止", async () => {
  const view = mount("a");
  await calls[0].answer(1);
  await pass(60_000);
  expect(calls).toHaveLength(2);
  await calls[1].answer(1);
  await setVisibility("hidden");
  await pass(180_000);
  await tell("now");
  expect(calls).toHaveLength(2);
  await setVisibility("visible");
  expect(calls).toHaveLength(3);
  await fire(window, "focus"); // 和回到前台一起来：前一次还在路上，不再读
  expect(calls).toHaveLength(3);
  await calls[2].answer(1);
  await fire(window, "focus");
  expect(calls).toHaveLength(4);
  view.unmount();
  await pass(180_000);
  await tell("now");
  expect(calls).toHaveLength(4);
});

it("恢复联网、用户做完一步：马上读，不等还在路上的那一次", async () => {
  mount("a");
  await fire(window, "online");
  expect(calls).toHaveLength(2);
  await tell("now");
  expect(calls).toHaveLength(3);
});

it("从手机上的副本换成服务器的数据：马上读，数字不变成“—”", async () => {
  const view = mount("a", true);
  await calls[0].answer(2);
  view.rerender({ id: "a", offline: false });
  expect(calls).toHaveLength(2);
  expect(view.result.current?.needs_action).toBe(2);
});

it("切换展会：同一次渲染就清掉旧数字，旧展会晚到的结果丢弃", async () => {
  const seen: [string | null, number | undefined][] = [];
  const view = renderHook(
    ({ id }: { id: string }) => {
      const counts = useExhibitionCounts(id);
      seen.push([id, counts?.needs_action]);
      return counts;
    },
    { initialProps: { id: "a" } },
  );
  await calls[0].answer(9);
  await tell("now"); // a 的又一次读取，切换时还在路上
  view.rerender({ id: "b" });
  expect(view.result.current).toBeNull();
  expect(calls[2].id).toBe("b");
  await calls[1].answer(8);
  expect(view.result.current).toBeNull();
  await calls[2].answer(0);
  expect(view.result.current?.needs_action).toBe(0);
  expect(seen.filter(([id]) => id === "b").map(([, n]) => n)).not.toContain(9);
  expect(seen.filter(([id]) => id === "b").map(([, n]) => n)).not.toContain(8);
});

it("切走再切回来：也先清掉，不拿切走以前的数字当现在的", async () => {
  const view = mount("a");
  await calls[0].answer(9);
  view.rerender({ id: "b", offline: false });
  view.rerender({ id: "a", offline: false });
  expect(view.result.current).toBeNull();
});

it("切换后新展会读取失败：一直是“—”，不回到旧展会的数字", async () => {
  const view = mount("a");
  await calls[0].answer(9);
  view.rerender({ id: "b", offline: false });
  await calls[1].fail();
  expect(view.result.current).toBeNull();
});

it("同一个展会重新读取期间、读取失败时都保留原来的数字", async () => {
  const view = mount("a");
  await calls[0].answer(3);
  await tell("now");
  expect(view.result.current?.needs_action).toBe(3);
  await calls[1].fail();
  expect(view.result.current?.needs_action).toBe(3);
});

it("先发出的结果晚到：不盖掉后发出的，数字不倒退", async () => {
  const view = mount("a");
  await tell("now");
  await calls[1].answer(2);
  await calls[0].answer(5);
  expect(view.result.current?.needs_action).toBe(2);
});

it("后发出的失败了：先发出的结果照样用", async () => {
  const view = mount("a");
  await tell("now");
  await calls[1].fail();
  await calls[0].answer(5);
  expect(view.result.current?.needs_action).toBe(5);
});

it("打开首页：正在读就不再读，没有在读才读", async () => {
  mount("a");
  await tell("opened");
  expect(calls).toHaveLength(1);
  await calls[0].answer(1);
  await tell("opened");
  expect(calls).toHaveLength(2);
});

it.each([
  [5, 0, 2],
  [5, 2400, 5],
  [10, 400, 3], // 4 秒内传完 10 条（QA 上限 4）
  [10, 600, 4], // 每条 0.6 秒（QA 上限 6）
  [20, 490, 5], // 不到 10 秒，条数再多也是 5
])(
  "传上去 %i 条，每条隔 %i 毫秒：最多读 %i 次，最后一条传完 2.5 秒内有一次更晚的读取",
  async (count, every, most) => {
    mount("a");
    await calls[0].answer(0);
    let lastRead = -1;
    let lastUpload = -1;
    let step = 0;
    load.mockImplementation(async () => {
      lastRead = step++;
      return { recorded_today: 0, needs_action: 0, confirmed: 0 };
    });
    load.mockClear();
    for (let i = 0; i < count; i += 1) {
      if (i) await pass(every);
      lastUpload = step++;
      await tell("queue");
      if (i === 0) expect(load).toHaveBeenCalledTimes(1); // 第一条不等
    }
    await pass(QUEUE_READ_GAP_MS);
    expect(load.mock.calls.length).toBeLessThanOrEqual(most);
    expect(lastRead).toBeGreaterThan(lastUpload);
    const reads = load.mock.calls.length;
    await pass(QUEUE_READ_GAP_MS * 3);
    expect(load).toHaveBeenCalledTimes(reads);
  },
);

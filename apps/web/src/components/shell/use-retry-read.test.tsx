import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRetryRead } from "./use-retry-read";

/* 打开时没读到 /me，之后什么时候自己再读（EA-M1A-01）。时钟是假的，`read` 只计数。 */
const read = vi.fn();
const DOWN = { status: 503 };

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}
const online = () => window.dispatchEvent(new Event("online"));
const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
const mount = () => renderHook(() => useRetryRead(read)).result.current;

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility("visible");
  read.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("useRetryRead", () => {
  it("一直读不到：隔 5 秒、30 秒、2 分钟、10 分钟、10 分钟各读一次，没有多的", async () => {
    const retry = mount();
    const at: number[] = [];
    const startedAt = Date.now();
    read.mockImplementation(() => {
      at.push((Date.now() - startedAt) / 1000);
      retry.failed(DOWN);
    });
    retry.failed(DOWN);
    for (let second = 0; second < 1400; second += 1) await pass(1000);
    expect(at).toEqual([5, 35, 155, 755, 1355]);
  });

  it.each([
    ["恢复联网", online],
    [
      "回到前台",
      () => {
        setVisibility("hidden");
        setVisibility("visible");
      },
    ],
  ])("%s：立即读，再失败时从 5 秒重新数起", async (_name, wake) => {
    const retry = mount();
    for (let i = 0; i < 4; i += 1) retry.failed(DOWN); // 已经退到 10 分钟
    wake();
    expect(read).toHaveBeenCalledTimes(1);
    retry.failed(DOWN);
    await pass(4999);
    expect(read).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("恢复联网和回到前台一起发生、网络来回跳：一秒内只读一次", async () => {
    const retry = mount();
    read.mockImplementation(() => retry.failed(DOWN));
    retry.failed(DOWN);
    for (let i = 0; i < 10; i += 1) {
      online();
      setVisibility("visible");
    }
    expect(read).toHaveBeenCalledTimes(1);
    await pass(1000);
    online();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("页面在后台：到点不读，恢复联网也不读；回到前台立即读", async () => {
    const retry = mount();
    retry.failed(DOWN);
    setVisibility("hidden");
    await pass(60_000);
    online();
    expect(read).not.toHaveBeenCalled();
    setVisibility("visible");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("429：等满 Retry-After 才读，期间的事件也不提前", async () => {
    const retry = mount();
    retry.failed({ status: 429, retryAfter: 40 });
    await pass(39_000);
    online();
    expect(read).not.toHaveBeenCalled();
    await pass(1000);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("还没失败过、已经读到、已经卸载：都不读", async () => {
    const { result, unmount } = renderHook(() => useRetryRead(read));
    online();
    result.current.failed(DOWN);
    result.current.done();
    online();
    await pass(60_000);
    result.current.failed(DOWN);
    unmount();
    online();
    await pass(60_000);
    expect(read).not.toHaveBeenCalled();
  });
});

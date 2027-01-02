import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listenBeforeRouter,
  onStay,
  stayLeaving,
  stayOnBack,
  useBackAttempt,
} from "./use-stay-on-back";

// 和应用里一样，比路由先注册（`instrumentation-client.ts`）。
listenBeforeRouter();

/* 放开“留在这一页”以后，应用要自己换页面时等什么（EA-M1A-04）。整条路径见 tests/ea08-login-lost-unsaved.spec.ts。 */
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("放开以后：后退到了才算完，这时多放的那条已经退掉", async () => {
  const release = stayOnBack();
  expect(onStay()).toBe(true);
  expect(stayLeaving()).toBeNull();
  release();
  const leaving = stayLeaving();
  expect(leaving).not.toBeNull();
  expect(onStay()).toBe(true); // 后退是异步的，还没到
  await leaving;
  expect(onStay()).toBe(false);
  expect(stayLeaving()).toBeNull();
});

it("后退一直没有到：最多等 1 秒", async () => {
  vi.useFakeTimers();
  vi.spyOn(window.history, "back").mockImplementation(() => {});
  stayOnBack()();
  const leaving = stayLeaving();
  await vi.advanceTimersByTimeAsync(1_000);
  await leaving;
  expect(stayLeaving()).toBeNull();
});

/* 后退期间不让 Next 换页面（EA-DEVICE-06）。`router` 像 Next 一样在 window 上普通地监听，记下它看到的地址。 */
describe("keepPage", () => {
  const seen: string[] = [];
  const router = () => void seen.push(window.location.pathname);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

  function start() {
    window.history.pushState(null, "", "/first");
    window.history.pushState(null, "", "/previous");
    window.history.pushState(null, "", "/opener");
    window.addEventListener("popstate", router);
    seen.length = 0;
  }
  afterEach(() => window.removeEventListener("popstate", router));

  it("一次退两步：先通知一次，走回来，路由一次都没看到别的地址", async () => {
    start();
    const release = stayOnBack({ keepPage: true });
    const onBack = vi.fn();
    const { unmount } = renderHook(() => useBackAttempt(onBack));
    const forward = vi.spyOn(window.history, "forward");
    window.history.go(-2);
    await settle();
    expect(window.location.pathname).toBe("/opener");
    expect(onStay()).toBe(true);
    // 落在前一页、再落在打开它的那一页，各通知、各前进一次；晚的那个监听没有再来一遍。
    expect(onBack).toHaveBeenCalledTimes(2);
    expect(forward).toHaveBeenCalledTimes(2);
    expect(seen).toEqual(["/opener"]); // 只看到走回多放的那条
    unmount();
    release();
    await stayLeaving();
  });

  it("通知以后放开了（没有字）：这次后退归路由，不拦也不前进", async () => {
    start();
    const release = stayOnBack({ keepPage: true });
    const { unmount } = renderHook(() => useBackAttempt(release));
    window.history.go(-2);
    await settle();
    expect(window.location.pathname).toBe("/previous");
    expect(seen).toEqual(["/previous"]);
    unmount();
  });

  it("放开以后再也不拦", async () => {
    start();
    stayOnBack({ keepPage: true })();
    await stayLeaving();
    seen.length = 0;
    window.history.back();
    await settle();
    expect(seen).toEqual(["/previous"]);
  });

  it("通知时这一页放开、外壳还留着：同一次后退不通知第二遍，只前进一次", async () => {
    start();
    const shell = stayOnBack();
    const page = stayOnBack({ keepPage: true });
    const onBack = vi.fn(page);
    const { unmount } = renderHook(() => useBackAttempt(onBack));
    const forward = vi.spyOn(window.history, "forward");
    window.history.back();
    await settle();
    expect(onBack).toHaveBeenCalledOnce();
    expect(forward).toHaveBeenCalledOnce();
    expect(onStay()).toBe(true);
    unmount();
    shell();
    await stayLeaving();
  });

  it("没有 keepPage 的（外壳、阻断面板）照旧：路由看得到；两种都在时，keepPage 放开后也照旧", async () => {
    start();
    const shell = stayOnBack();
    const onBack = vi.fn();
    const { unmount } = renderHook(() => useBackAttempt(onBack));
    window.history.back();
    await settle();
    expect(seen).toEqual(["/opener", "/opener"]);
    expect(onBack).toHaveBeenCalledOnce();

    const page = stayOnBack({ keepPage: true });
    page();
    seen.length = 0;
    window.history.go(-2);
    await settle();
    expect(seen).toEqual(["/previous", "/opener", "/opener"]);
    expect(onBack).toHaveBeenCalledTimes(3);
    unmount();
    shell();
    await stayLeaving();
  });
});

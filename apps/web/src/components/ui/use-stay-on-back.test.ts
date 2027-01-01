import { afterEach, expect, it, vi } from "vitest";
import { onStay, stayLeaving, stayOnBack } from "./use-stay-on-back";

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

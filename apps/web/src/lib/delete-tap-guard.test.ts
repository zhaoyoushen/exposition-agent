import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DELETE_TAP_QUIET_MS,
  deleteTapGuardBlocks,
  resetDeleteTapGuard,
  startDeleteTapGuard,
} from "./delete-tap-guard";

/* EA-19 U2：按用户停手算的保护（规则见 delete-tap-guard.ts）。 */

let now = 1000;
vi.spyOn(performance, "now").mockImplementation(() => now);

const pointerClick = () => new MouseEvent("click", { detail: 1 });
const keyboardClick = () => new MouseEvent("click", { detail: 0 });
const pointerDown = () => document.dispatchEvent(new Event("pointerdown"));

afterEach(() => resetDeleteTapGuard());

describe("delete-tap-guard", () => {
  it("没开始时不拦", () => {
    expect(deleteTapGuardBlocks(pointerClick())).toBe(false);
  });

  it("每次按下重新计 400ms；停手 400ms 后彻底结束", () => {
    startDeleteTapGuard();
    now += 300;
    pointerDown();
    expect(deleteTapGuardBlocks(pointerClick())).toBe(true);
    now += 300; // 离最后一次按下 300ms
    pointerDown();
    expect(deleteTapGuardBlocks(pointerClick())).toBe(true);
    now += DELETE_TAP_QUIET_MS; // 停手 400ms 后的这一下是有意的
    pointerDown();
    expect(deleteTapGuardBlocks(pointerClick())).toBe(false);
    now += 50; // 结束后不再恢复
    pointerDown();
    expect(deleteTapGuardBlocks(pointerClick())).toBe(false);
  });

  it("键盘激活（detail 为 0）不拦", () => {
    startDeleteTapGuard();
    now += 100;
    expect(deleteTapGuardBlocks(keyboardClick())).toBe(false);
    expect(deleteTapGuardBlocks(pointerClick())).toBe(true);
  });
});

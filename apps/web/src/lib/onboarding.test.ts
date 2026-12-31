import { beforeEach, describe, expect, it, vi } from "vitest";

/* EA-21 上手引导的三个标记：按账号记在手机上；读不出来当作“做过了 / 关掉了”。 */

const getMeta = vi.fn();
const setMeta = vi.fn();
vi.mock("./local-queue/store", () => ({ getMeta, setMeta }));
const {
  forgetOnboardingSession,
  holdBackOnboarding,
  noteOnboardingDone,
  onboardingHeldBack,
  onboardingKnownDone,
  onboardingKeys,
  readMark,
  setMark,
} = await import("./onboarding");

beforeEach(() => {
  getMeta.mockReset();
  setMeta.mockReset();
});

describe("引导标记", () => {
  it("三个键都带账号，各不相同", () => {
    expect(onboardingKeys("u1")).toEqual([
      "onboarding_done:u1",
      "tip_sender_closed:u1",
      "tip_invite_done:u1",
    ]);
  });

  it("没记过是 false，记过是 true", async () => {
    getMeta.mockResolvedValueOnce(null);
    expect(await readMark("onboarding_done:u1")).toBe(false);
    getMeta.mockResolvedValueOnce(true);
    expect(await readMark("onboarding_done:u1")).toBe(true);
  });

  it("手机存储读不出来：当作做过，不出引导", async () => {
    getMeta.mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    expect(await readMark("onboarding_done:u1")).toBe(true);
  });

  it("手机存储一直不回答：等 1.5 秒后当作做过，不让应用停在“正在读取…”", async () => {
    vi.useFakeTimers();
    getMeta.mockReturnValueOnce(new Promise(() => undefined));
    const reading = readMark("onboarding_done:u1");
    let settled: boolean | null = null;
    void reading.then((value) => (settled = value));
    await vi.advanceTimersByTimeAsync(1400);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(true);
    vi.useRealTimers();
  });

  it("记下标记；写不进去不报错", async () => {
    setMeta.mockResolvedValueOnce(undefined);
    await setMark("tip_invite_done:u1");
    expect(setMeta).toHaveBeenCalledWith("tip_invite_done:u1", true);
    setMeta.mockRejectedValueOnce(new Error("quota"));
    await expect(setMark("tip_invite_done:u1")).resolves.toBeUndefined();
  });

  it("读到过“做过”记在内存里，退出后清掉", () => {
    expect(onboardingKnownDone("u1")).toBe(false);
    noteOnboardingDone("u1");
    expect(onboardingKnownDone("u1")).toBe(true);
    expect(onboardingKnownDone("u2")).toBe(false);
    forgetOnboardingSession();
    expect(onboardingKnownDone("u1")).toBe(false);
  });

  it("离线打开时决定这次不出引导：按账号记在内存里，退出后清掉", () => {
    expect(onboardingHeldBack("u1")).toBe(false);
    holdBackOnboarding("u1");
    expect(onboardingHeldBack("u1")).toBe(true);
    expect(onboardingHeldBack("u2")).toBe(false);
    forgetOnboardingSession();
    expect(onboardingHeldBack("u1")).toBe(false);
  });
});

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { exhibitionSubtitle, exhibitionToday } from "@/lib/exhibition-context";

/* 顶部条第二行：用手机上的副本打开、今天有几个展会在展期内而当前的不在时，写明先记到这里（Designer 2027-01-01）。 */
const shell = {
  status: "ready",
  current: null as unknown,
  exhibitions: [] as unknown[],
  offline: true,
  switcherOpen: false,
  setSwitcherOpen: () => undefined,
  switchExhibition: async () => true,
};
vi.mock("./shell-provider", () => ({ useShell: () => shell }));
vi.mock("../device/device-queue", () => ({
  useDeviceQueue: () => ({ sync: null, openPanel: () => undefined }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }) }));
const { TopBar } = await import("./top-bar");

const day = (offset: number) =>
  exhibitionToday("Europe/Berlin", new Date(Date.now() + offset * 86_400_000));
const show = (name: string, start: string | null, end: string | null) => ({
  id: name,
  name,
  timezone: "Europe/Berlin",
  start_date: start,
  end_date: end,
  default_owner_name: null,
});
const ENDED = show("昨天结束的展", day(-3), day(-1));
const SOON = show("下周的展", day(5), day(7));
const UNDATED = show("没填日期的展", null, null);
const A = show("甲展", day(0), day(2));
const B = show("乙展", day(-1), day(1));

function bar(current: typeof A, exhibitions: unknown[], offline = true) {
  Object.assign(shell, { current, exhibitions, offline });
  render(<TopBar />);
  return screen.getByRole("button", { name: /^当前展会/ });
}
afterEach(() => {
  cleanup();
  shell.switcherOpen = false;
});

it.each([
  ["已结束", ENDED, "已结束 · 先记到这里"],
  ["还没开始", SOON, "还没开始 · 先记到这里"],
  ["没填开始日期", UNDATED, "没填日期 · 先记到这里"],
])("%s：第二行写先记到这里，读屏也读这一句", (_state, current, text) => {
  const button = bar(current, [current, A, B]);
  expect(button.getAttribute("aria-label")).toBe(
    `当前展会：${current.name}，${text}，点按切换展会`,
  );
  const line = within(button).getByText(text);
  expect(line.className).toMatch(/text-signal-ink/);
  expect(line.className).toMatch(/font-semibold/);
  expect(line.className).not.toMatch(/text-muted/);
});

it.each([
  ["已经换成服务器的数据", ENDED, [ENDED, A, B], false],
  ["今天只有一个在展期内", ENDED, [ENDED, A], true],
  ["今天没有在展期内的", ENDED, [ENDED, SOON], true],
  ["当前展会就在展期内", A, [ENDED, A, B], true],
])("%s：和原来一样", (_when, current, list, offline) => {
  const text = exhibitionSubtitle(current, new Date());
  const line = within(bar(current, list, offline)).getByText(text);
  expect(line.className).toMatch(/text-muted/);
  expect(line.className).not.toMatch(/text-signal-ink/);
});

it("切换面板里的各行仍写日期", () => {
  shell.switcherOpen = true;
  bar(ENDED, [ENDED, A, B]);
  expect(screen.getByText(exhibitionSubtitle(ENDED, new Date()))).toBeTruthy();
  expect(screen.getAllByText(/先记到这里/)).toHaveLength(1);
});

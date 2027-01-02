import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * 切换展会的请求还没回来用户就离开了：切换照样生效，但不再把用户带走，不然别的页面上正在打的字会丢
 * （EA-DEVICE-07，QA 的用例）。“我的展会”和旧的 /exhibitions/[id] 链接两处，各有“还在就跳转”的对照。
 */
const row = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: "2026-03-14",
  default_owner_name: null,
  can_edit: true,
});
let done: (ok: boolean) => void;
const shell = {
  status: "ready",
  exhibitions: [row("a", "甲展"), row("b", "乙展")],
  current: row("a", "甲展"),
  switchExhibition: vi.fn(() => new Promise<boolean>((resolve) => (done = resolve))),
};
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
vi.mock("../shell/shell-gate", () => ({
  ShellGate: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("../shell/app-page", () => ({
  AppPage: ({ children }: { children: React.ReactNode }) => children,
}));
const moved: string[] = [];
const router = { push: (to: string) => moved.push(to), replace: (to: string) => moved.push(to) };
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const { MyExhibitions } = await import("./my-exhibitions");
const { LegacyExhibitionRedirect } = await import("../shell/legacy-exhibition-redirect");

beforeEach(() => {
  moved.length = 0;
  shell.switchExhibition.mockClear();
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe.each([
  {
    name: "我的展会",
    to: "/leads",
    start: () => {
      render(<MyExhibitions />);
      fireEvent.click(screen.getByText("乙展"));
    },
  },
  {
    name: "旧的展会链接",
    to: "/record",
    start: () => void render(<LegacyExhibitionRedirect exhibitionId="b" to="/record" />),
  },
])("$name：等切换结果", ({ to, start }) => {
  it("对照：还在这一页，照常跳转", async () => {
    start();
    expect(shell.switchExhibition).toHaveBeenCalledWith("b");
    await act(async () => done(true));
    expect(moved).toEqual([to]);
  });

  it.each([
    ["页面已经换掉", cleanup],
    ["地址已经变了", () => window.history.replaceState(null, "", "/me")],
  ])("%s：不跳转", async (_name, leave) => {
    start();
    leave();
    await act(async () => done(true));
    expect(moved).toEqual([]);
  });
});

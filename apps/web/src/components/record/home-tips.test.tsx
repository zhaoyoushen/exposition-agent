import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Exhibition } from "@/lib/exhibition-context";

/* EA-21 首页提示卡（13-05、13-15；states.md §7“首页提示卡的规则”）。 */

type Shell = {
  me: { role: "admin" | "member" };
  userId: string;
  senderName: string | null;
  offline: boolean;
};
let shell: Shell;
vi.mock("../shell/shell-provider", () => ({ useShell: () => shell }));
const marks = new Map<string, unknown>();
const getMeta = vi.fn(async (key: string) => marks.get(key) ?? null);
const setMeta = vi.fn(async (key: string, value: unknown) => void marks.set(key, value));
vi.mock("@/lib/local-queue/store", () => ({ getMeta, setMeta }));
const { HomeTips } = await import("./home-tips");

const NOW = Date.parse("2026-03-01T09:00:00Z");
const fair = (start: string, end: string) =>
  ({
    id: "fair-1",
    name: "法兰克福春季家居展",
    timezone: "Europe/Berlin",
    start_date: start,
    end_date: end,
  }) as Exhibition;
const LATER = fair("2026-03-11", "2026-03-14");
const focusAfterLast = vi.fn();

async function show(exhibition = LATER) {
  const view = render(
    <HomeTips exhibition={exhibition} now={NOW} focusAfterLast={focusAfterLast} />,
  );
  await act(async () => undefined);
  return view;
}
const titles = () =>
  screen.queryAllByRole("link").map((link) => link.querySelector("b")?.textContent);

beforeEach(() => {
  shell = { me: { role: "admin" }, userId: "u1", senderName: "", offline: false };
  marks.clear();
  getMeta.mockClear();
  setMeta.mockClear();
  focusAfterLast.mockClear();
});
afterEach(cleanup);

describe("首页提示卡", () => {
  it("管理员、英文姓名为空：两张，“填写发件人资料”在上", async () => {
    await show();
    expect(titles()).toEqual(["填写发件人资料 ›", "邀请同事一起记 ›"]);
    const [sender, invite] = screen.getAllByRole("link");
    expect(sender.getAttribute("href")).toBe("/me/sender");
    expect(sender.textContent).toContain("英文姓名还没填，邮件落款要用。");
    expect(invite.getAttribute("href")).toBe("/team");
    expect(invite.textContent).toContain("同事的客户会汇总到同一张 Excel。");
    // 卡片里只有文字链接和 ✕，没有别的按钮。
    expect(screen.getAllByRole("button").map((item) => item.getAttribute("aria-label"))).toEqual([
      "关闭“填写发件人资料”提示",
      "关闭“邀请同事一起记”提示",
    ]);
  });

  it("成员：只有“填写发件人资料”", async () => {
    shell.me.role = "member";
    await show();
    expect(titles()).toEqual(["填写发件人资料 ›"]);
  });

  it("英文姓名填了：没有这张；只看这一栏", async () => {
    shell.senderName = "Amy Wang";
    await show();
    expect(titles()).toEqual(["邀请同事一起记 ›"]);
  });

  it("英文姓名不知道（没读到）：不显示这张，也不出错", async () => {
    shell.senderName = null;
    await show();
    expect(titles()).toEqual(["邀请同事一起记 ›"]);
  });

  it("展会举办期间两张都不显示（第一天和最后一天都算）", async () => {
    for (const exhibition of [fair("2026-03-01", "2026-03-04"), fair("2026-02-26", "2026-03-01")]) {
      const view = await show(exhibition);
      expect(titles()).toEqual([]);
      view.unmount();
    }
    await show(fair("2026-02-20", "2026-02-28"));
    expect(titles()).toHaveLength(2);
  });

  it("离线打开：不显示", async () => {
    shell.offline = true;
    await show();
    expect(titles()).toEqual([]);
  });

  it("标记读出来之前什么都不画；读不出来当作已关掉", async () => {
    getMeta.mockRejectedValue(new Error("IndexedDB unavailable"));
    render(<HomeTips exhibition={LATER} now={NOW} focusAfterLast={focusAfterLast} />);
    expect(titles()).toEqual([]);
    await act(async () => undefined);
    expect(titles()).toEqual([]);
    getMeta.mockImplementation(async (key: string) => marks.get(key) ?? null);
  });

  it("这台手机上生成过邀请链接：没有“邀请同事一起记”", async () => {
    marks.set("tip_invite_done:u1", true);
    await show();
    expect(titles()).toEqual(["填写发件人资料 ›"]);
  });

  it("关掉一张不影响另一张：记下这一张，焦点移到剩下的那张", async () => {
    await show();
    fireEvent.click(screen.getByRole("button", { name: "关闭“填写发件人资料”提示" }));
    expect(titles()).toEqual(["邀请同事一起记 ›"]);
    expect(setMeta).toHaveBeenCalledTimes(1);
    expect(setMeta).toHaveBeenCalledWith("tip_sender_closed:u1", true);
    expect(document.activeElement).toBe(screen.getByRole("link"));
    expect(focusAfterLast).not.toHaveBeenCalled();
  });

  it("关掉最后一张：焦点交给“刚刚记的”标题；下次打开不再出现", async () => {
    shell.me.role = "member";
    const view = await show();
    fireEvent.click(screen.getByRole("button", { name: "关闭“填写发件人资料”提示" }));
    expect(titles()).toEqual([]);
    expect(focusAfterLast).toHaveBeenCalledTimes(1);
    view.unmount();
    await show();
    expect(titles()).toEqual([]);
  });

  it("按账号记：换一个账号，上一个人关掉的不算", async () => {
    marks.set("tip_sender_closed:u1", true);
    marks.set("tip_invite_done:u1", true);
    shell.userId = "u2";
    await show();
    expect(titles()).toHaveLength(2);
  });
});

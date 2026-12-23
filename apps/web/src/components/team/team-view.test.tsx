import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import type { InviteStatus, Member, MemberList } from "@/lib/team-api";
import { TeamView, type TeamActions } from "./team-view";

/*
 * EA-03b /team：作废链接、生成新链接、把自己降为成员先确认（14-11、14-12、14-13）；
 * 移除成员没拿到明确结果时先刷新成员列表（第 20 条，14-09、14-10）；
 * 管理员的“邀请同事加入”固定在底部操作栏，普通成员没有这个按钮。
 */

afterEach(cleanup);

// jsdom 没有实现 <dialog> 的 showModal/close；真实的模态和焦点行为在 Playwright 里验证。
HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
  this.removeAttribute("open");
};

const member = (id: string, name: string, extra: Partial<Member> = {}): Member => ({
  user_id: id,
  display_name: name,
  role: "member",
  is_me: false,
  customer_count: 3,
  can_promote: true,
  can_demote: false,
  can_remove: true,
  ...extra,
});
const me = member("u1", "陈一", {
  role: "admin",
  is_me: true,
  can_promote: false,
  can_demote: true,
  can_remove: false,
});
const li = member("u3", "李强");
const list = (items: Member[], canManage = true): MemberList => ({
  can_manage: canManage,
  admin_count: 2,
  items,
});
const active: InviteStatus = { active: true, expires_at: "2027-03-19T09:00:00Z" };
const offline = () => new ApiError("网络不通", 0, undefined, "NETWORK");

function actions(overrides: Partial<TeamActions> = {}): TeamActions {
  return {
    createInvite: vi.fn(async () => ({ link: "https://x/join#t=abc", expires_at: "2027-03-26" })),
    revokeInvite: vi.fn(async () => undefined),
    setRole: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    refreshInvite: vi.fn(async () => active),
    refreshMembers: vi.fn(async () => list([me, li])),
    notify: vi.fn(),
    ...overrides,
  };
}

async function openRemove(a: TeamActions) {
  render(<TeamView members={list([me, li])} invite={active} actions={a} />);
  await userEvent.click(screen.getByRole("button", { name: /李强/ }));
  await userEvent.click(screen.getByRole("button", { name: "移除出团队" }));
}

describe("移除成员结果不明确（第 20 条）", () => {
  it("对方已经不在：按成功处理", async () => {
    const a = actions({
      remove: vi.fn(async () => Promise.reject(offline())),
      refreshMembers: vi.fn(async () => list([me])),
    });
    await openRemove(a);
    await userEvent.click(screen.getByRole("button", { name: "仍然移除" }));
    await waitFor(() => expect(a.notify).toHaveBeenCalledWith("已移除 李强。"));
    expect(a.refreshMembers).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("对方还在：“没移除成功，请再试一次。”+“再移除一次”；重试返回 404 NOT_FOUND 按成功处理", async () => {
    const remove = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("x", 504))
      .mockRejectedValueOnce(new ApiError("成员不存在", 404, undefined, "NOT_FOUND"));
    const a = actions({ remove });
    await openRemove(a);
    await userEvent.click(screen.getByRole("button", { name: "仍然移除" }));
    expect(await screen.findByText("没移除成功，请再试一次。")).toBeTruthy();
    // 同一屏只一条横幅：红色横幅替换黄色提醒。
    expect(screen.queryByText("对方手机上可能还有没同步的内容")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "再移除一次" }));
    await waitFor(() => expect(a.notify).toHaveBeenCalledWith("已移除 李强。"));
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("重试移除得到 404：成员列表立即更新，这一行消失，不用重新加载（QA D3）", async () => {
    const remove = vi
      .fn()
      .mockRejectedValueOnce(new ApiError("x", 504))
      .mockRejectedValueOnce(new ApiError("成员不存在", 404, undefined, "NOT_FOUND"));
    // 第一次刷新：人还在（显示“再移除一次”）；之后别的管理员移除了他，第二次刷新已经没有他。
    const refreshMembers = vi
      .fn()
      .mockResolvedValueOnce(list([me, li]))
      .mockResolvedValueOnce(list([me]));
    // 和 TeamPage 一样：刷新的结果就是页面上的成员列表。
    function Harness() {
      const [members, setMembers] = useState(list([me, li]));
      const a = actions({
        remove,
        refreshMembers: async () => {
          const next = await refreshMembers();
          setMembers(next);
          return next;
        },
      });
      return <TeamView members={members} invite={active} actions={a} />;
    }
    render(<Harness />);
    await userEvent.click(screen.getByRole("button", { name: /李强/ }));
    await userEvent.click(screen.getByRole("button", { name: "移除出团队" }));
    await userEvent.click(screen.getByRole("button", { name: "仍然移除" }));
    await userEvent.click(await screen.findByRole("button", { name: "再移除一次" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: /李强/ })).toBeNull();
    expect(screen.queryByText("李强")).toBeNull();
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it("刷新也失败：“没能确认是否移除成功”+“重新确认”（只再刷新，不再提交）", async () => {
    const refreshMembers = vi
      .fn()
      .mockRejectedValueOnce(offline())
      .mockResolvedValueOnce(list([me]));
    const a = actions({ remove: vi.fn(async () => Promise.reject(offline())), refreshMembers });
    await openRemove(a);
    await userEvent.click(screen.getByRole("button", { name: "仍然移除" }));
    expect(await screen.findByText("没能确认是否移除成功")).toBeTruthy();
    expect(screen.getByText("连接不上，请检查网络后重新确认。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "再移除一次" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "重新确认" }));
    await waitFor(() => expect(a.notify).toHaveBeenCalledWith("已移除 李强。"));
    expect(a.remove).toHaveBeenCalledTimes(1);
  });

  it("明确的拒绝（4xx）：显示后端原因，不刷新", async () => {
    const a = actions({
      remove: vi.fn(async () =>
        Promise.reject(new ApiError("团队至少要有一位管理员", 409, undefined, "LAST_ADMIN")),
      ),
    });
    await openRemove(a);
    await userEvent.click(screen.getByRole("button", { name: "仍然移除" }));
    expect(await screen.findByText("团队至少要有一位管理员")).toBeTruthy();
    // 明确的拒绝：按钮不改字（Designer R1），不显示“再移除一次”。
    expect(screen.getByRole("button", { name: "仍然移除" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "再移除一次" })).toBeNull();
    expect(a.refreshMembers).not.toHaveBeenCalled();
  });
});

describe("二次确认（14-11、14-12、14-13）", () => {
  it("作废现有链接：先在同一面板里确认，焦点在“关闭”；“先不作废”回到原内容，不调用接口", async () => {
    const a = actions();
    render(<TeamView members={list([me, li])} invite={active} actions={a} />);
    await userEvent.click(screen.getByRole("button", { name: "邀请同事加入" }));
    await userEvent.click(screen.getByRole("button", { name: "作废现有链接" }));
    expect(screen.getByRole("heading", { name: "作废现在的邀请链接？" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("关闭"));
    await userEvent.click(screen.getByRole("button", { name: "先不作废" }));
    expect(screen.getByRole("heading", { name: "邀请同事加入" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.textContent).toBe("作废现有链接"));
    expect(a.revokeInvite).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "作废现有链接" }));
    await userEvent.click(screen.getByRole("button", { name: "作废链接" }));
    expect(a.revokeInvite).toHaveBeenCalledTimes(1);
  });

  it("已有有效链接时生成新链接要确认，正文写现有链接的有效期", async () => {
    const a = actions();
    render(<TeamView members={list([me, li])} invite={active} actions={a} />);
    await userEvent.click(screen.getByRole("button", { name: "邀请同事加入" }));
    await userEvent.click(screen.getByRole("button", { name: "生成新链接" }));
    expect(screen.getByRole("heading", { name: "生成新的邀请链接？" })).toBeTruthy();
    expect(screen.getByText(/生成新链接后它立刻失效/)).toBeTruthy();
    expect(a.createInvite).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "生成新链接" }));
    expect(await screen.findByRole("heading", { name: "邀请链接已生成" })).toBeTruthy();
  });

  it("没有有效链接时直接生成，不经过确认", async () => {
    const a = actions();
    render(
      <TeamView
        members={list([me, li])}
        invite={{ active: false, expires_at: null }}
        actions={a}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "邀请同事加入" }));
    await userEvent.click(screen.getByRole("button", { name: "生成邀请链接" }));
    expect(a.createInvite).toHaveBeenCalledTimes(1);
  });

  it("生成结果不明确、刷新后已经有新链接：按“已有链接”显示（明文看不到）", async () => {
    const a = actions({
      createInvite: vi.fn(async () => Promise.reject(offline())),
      refreshInvite: vi.fn(async () => ({ active: true, expires_at: "2027-03-26T09:00:00Z" })),
    });
    render(
      <TeamView
        members={list([me, li])}
        invite={{ active: false, expires_at: null }}
        actions={a}
      />,
    );
    await userEvent.click(screen.getByRole("button", { name: "邀请同事加入" }));
    await userEvent.click(screen.getByRole("button", { name: "生成邀请链接" }));
    await waitFor(() => expect(a.refreshInvite).toHaveBeenCalled());
    expect(screen.queryByText("没生成成功，请再试一次。")).toBeNull();
    expect(screen.queryByRole("heading", { name: "邀请链接已生成" })).toBeNull();
  });

  it("把自己降为成员要确认；给别人改角色不确认", async () => {
    const a = actions();
    render(<TeamView members={list([me, li])} invite={active} actions={a} />);
    await userEvent.click(screen.getByRole("button", { name: /陈一/ }));
    expect(screen.getByText("你可能持有从被移除成员转来的随手记，降级后无法再分配。")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "降为成员" }));
    expect(screen.getByRole("heading", { name: "把自己降为成员？" })).toBeTruthy();
    expect(a.setRole).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "降为成员" }));
    expect(a.setRole).toHaveBeenCalledWith(me, "member");
    cleanup();
    const b = actions();
    render(<TeamView members={list([me, li])} invite={active} actions={b} />);
    await userEvent.click(screen.getByRole("button", { name: /李强/ }));
    await userEvent.click(screen.getByRole("button", { name: "升为管理员" }));
    expect(b.setRole).toHaveBeenCalledWith(li, "admin");
  });
});

describe("改角色、作废的明确拒绝和刷新失败（Designer R1、文案）", () => {
  it("作废收到 4xx：横幅显示原因，“作废链接”不改字", async () => {
    const a = actions({
      revokeInvite: vi.fn(async () =>
        Promise.reject(new ApiError("现在不能作废。", 409, undefined, "CONFLICT")),
      ),
    });
    render(<TeamView members={list([me, li])} invite={active} actions={a} />);
    await userEvent.click(screen.getByRole("button", { name: "邀请同事加入" }));
    await userEvent.click(screen.getByRole("button", { name: "作废现有链接" }));
    await userEvent.click(screen.getByRole("button", { name: "作废链接" }));
    expect(await screen.findByText("现在不能作废。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "作废链接" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "再试一次" })).toBeNull();
  });

  it("改角色结果不明确、刷新超时：“没能确认角色是否改成功”+“连接超时，请重新确认。”", async () => {
    const a = actions({
      setRole: vi.fn(async () => Promise.reject(offline())),
      refreshMembers: vi.fn(async () =>
        Promise.reject(new ApiError("超时", 0, undefined, "TIMEOUT")),
      ),
    });
    render(<TeamView members={list([me, li])} invite={active} actions={a} />);
    await userEvent.click(screen.getByRole("button", { name: /李强/ }));
    await userEvent.click(screen.getByRole("button", { name: "升为管理员" }));
    expect(await screen.findByText("没能确认角色是否改成功")).toBeTruthy();
    expect(screen.getByText("连接超时，请重新确认。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "重新确认" })).toBeTruthy();
  });
});

describe("成员行", () => {
  it("自己的名字很长时只省略名字，“（我）”和“管理员”在省略部分之外", () => {
    const longMe = {
      ...me,
      display_name: "chen.yi.nordwind.trade.fair.sales.team.lead@example.test",
    };
    render(<TeamView members={list([longMe, li])} invite={active} actions={actions()} />);
    const name = screen.getByText(longMe.display_name);
    expect(name.className).toContain("truncate");
    const mine = screen.getByText("（我）");
    expect(name.contains(mine)).toBe(false);
    expect(mine.className).toContain("shrink-0");
    const role = screen.getByText("管理员");
    expect(name.contains(role)).toBe(false);
    expect(role.className).toContain("shrink-0");
  });
});

describe("/team 底部操作栏", () => {
  it("管理员：“邀请同事加入”在底部操作栏里", () => {
    render(<TeamView members={list([me, li])} invite={active} actions={actions()} />);
    const bar = screen.getByRole("region", { name: "邀请" });
    expect(bar.textContent).toBe("邀请同事加入");
  });

  it("普通成员：没有邀请按钮（也不显示禁用的），只有说明", () => {
    render(
      <TeamView
        members={list([{ ...li, is_me: true }], false)}
        invite={null}
        actions={actions()}
      />,
    );
    expect(screen.queryByRole("button", { name: "邀请同事加入" })).toBeNull();
    expect(screen.getByText("只有管理员能邀请或移除成员。需要时，请联系管理员。")).toBeTruthy();
  });
});

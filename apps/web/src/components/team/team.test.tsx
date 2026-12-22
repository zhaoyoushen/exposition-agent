import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inviteLink, tokenFromText } from "@/lib/team-api";
import { JoinView } from "./join-view";

/*
 * EA-03 前端规则：邀请令牌只放在链接片段里，粘贴什么格式都能取出；
 * /join 在登录前不显示任何团队信息，结果页按接口返回的团队名显示（docs/ux/states.md 第 8 节）。
 */

afterEach(cleanup);

describe("邀请链接", () => {
  const token = "Q2x4bF9yZWFsX3Rva2VuX2V4YW1wbGVfb25seQ-_ab";

  it("令牌放在 # 片段里，不进查询参数", () => {
    const link = inviteLink("https://app.example.com", token);
    expect(link).toBe(`https://app.example.com/join#t=${token}`);
    expect(new URL(link).search).toBe("");
  });

  it("完整链接、片段和裸令牌都能取出令牌；无关文字返回 null", () => {
    expect(tokenFromText(` https://x.test/join#t=${token} `)).toBe(token);
    expect(tokenFromText(`#t=${token}`)).toBe(token);
    expect(tokenFromText(token)).toBe(token);
    expect(tokenFromText("你好")).toBeNull();
    expect(tokenFromText("")).toBeNull();
  });
});

describe("JoinView", () => {
  it("未登录时不显示团队名，标题“先登录，再加入团队”，主按钮“登录”并带回 /join（15-14）", () => {
    render(<JoinView state={{ kind: "signed-out" }} />);
    expect(screen.queryByText(/Nordwind/)).toBeNull();
    expect(screen.getByRole("heading", { name: "先登录，再加入团队" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "登录" }).getAttribute("href")).toBe(
      "/login?next=/join",
    );
    expect(screen.getByRole("link", { name: "还没有账号，先注册" }).getAttribute("href")).toBe(
      "/register?next=/join",
    );
  });

  it("有客户数据时显示团队名和 PO 采用的说明", () => {
    render(<JoinView state={{ kind: "has_customer_data", teamName: "Nordwind 外贸" }} />);
    expect(screen.getByRole("heading", { name: "还不能加入“Nordwind 外贸”" })).toBeTruthy();
    expect(screen.getByText("只导出不会让你通过。")).toBeTruthy();
    // 只有随手记或录音也会被拒，所以文案写“客户资料或记录”（PO 2026-12-22）。
    expect(screen.getByText(/还有客户资料或记录/)).toBeTruthy();
    expect(screen.getByText(/再删除这些客户和记录/)).toBeTruthy();
  });

  it("未登录页如实说明令牌只保留在这个标签页", () => {
    render(<JoinView state={{ kind: "signed-out" }} />);
    expect(screen.getByText(/邀请链接只保留在这个标签页里/)).toBeTruthy();
  });

  it.each([
    ["", "请粘贴邀请链接。"],
    ["hello", "这不是邀请链接，请粘贴完整的链接。"],
  ])(
    "粘贴框取不到令牌（%j）：不提交，字段下方出错并聚焦输入框（Designer R3）",
    async (text, message) => {
      const onPaste = vi.fn();
      render(<JoinView state={{ kind: "no-token" }} accountEmail="a@b.c" onPaste={onPaste} />);
      const input = screen.getByLabelText("邀请链接");
      if (text) await userEvent.type(input, text);
      await userEvent.click(screen.getByRole("button", { name: "继续" }));
      expect(onPaste).not.toHaveBeenCalled();
      expect(screen.getByText(message)).toBeTruthy();
      expect(input.getAttribute("aria-invalid")).toBe("true");
      expect(document.activeElement).toBe(input);
      expect(screen.getByRole("heading", { name: "没有找到邀请链接" })).toBeTruthy();
    },
  );

  it("出错后按输入重新校验：空的提示换成“不是邀请链接”，改对立即去掉；失去焦点不改提示（Designer N1）", async () => {
    const onPaste = vi.fn();
    render(<JoinView state={{ kind: "no-token" }} accountEmail="a@b.c" onPaste={onPaste} />);
    const input = screen.getByLabelText("邀请链接");
    // 第一次点“继续”之前不显示出错。
    await userEvent.type(input, "xx");
    expect(screen.queryByText("这不是邀请链接，请粘贴完整的链接。")).toBeNull();
    await userEvent.clear(input);
    await userEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(screen.getByText("请粘贴邀请链接。")).toBeTruthy();
    await userEvent.type(input, "xx");
    expect(screen.queryByText("请粘贴邀请链接。")).toBeNull();
    expect(screen.getByText("这不是邀请链接，请粘贴完整的链接。")).toBeTruthy();
    // 失去焦点：提示不变。
    input.blur();
    expect(screen.getByText("这不是邀请链接，请粘贴完整的链接。")).toBeTruthy();
    await userEvent.clear(input);
    await userEvent.type(input, "https://x.test/join#t=Q2x4bF9yZWFsX3Rva2VuX2V4YW1wbGVfb25seQ");
    expect(screen.queryByText("这不是邀请链接，请粘贴完整的链接。")).toBeNull();
    expect(screen.queryByText("请粘贴邀请链接。")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
    // 改对后点一次“继续”就提交。
    await userEvent.click(screen.getByRole("button", { name: "继续" }));
    expect(onPaste).toHaveBeenCalledTimes(1);
  });

  it("“当前账号”的邮箱接在冒号后面，可在任意位置折行（Designer R2）", () => {
    render(
      <JoinView
        state={{ kind: "already_member", teamName: "X" }}
        accountEmail="averyveryverylongunbrokenmailbox@example.test"
      />,
    );
    const email = screen.getAllByText("averyveryverylongunbrokenmailbox@example.test")[0];
    expect(email.className).toContain("break-all");
    expect(email.parentElement?.textContent?.startsWith("当前账号：")).toBe(true);
  });

  it("核对失败两种原因只换标题（15-06）", () => {
    render(<JoinView state={{ kind: "check-failed", reason: "server" }} />);
    expect(screen.getByRole("heading", { name: "服务器暂时出错，没能核对邀请链接" })).toBeTruthy();
    expect(screen.getByText("邀请链接还保存在这一页。")).toBeTruthy();
  });

  it("链接无效时提供粘贴新链接的入口，不显示团队名", () => {
    render(<JoinView state={{ kind: "invalid" }} />);
    expect(screen.getByRole("heading", { name: "这个邀请链接用不了" })).toBeTruthy();
    expect(screen.getByLabelText("拿到新链接后粘贴到这里")).toBeTruthy();
  });
});

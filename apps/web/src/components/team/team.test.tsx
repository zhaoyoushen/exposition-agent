import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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
  it("未登录时不显示团队名，只引导登录或注册并带回 /join", () => {
    render(<JoinView state={{ kind: "signed-out" }} />);
    expect(screen.queryByText(/Nordwind/)).toBeNull();
    expect(screen.getByRole("link", { name: "登录后加入" }).getAttribute("href")).toBe(
      "/login?next=/join",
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

  it("没加入成功时用 alert 读出，朗读内容带上标题（QA EA-QA-09）", () => {
    render(
      <JoinView state={{ kind: "failed", message: "网络断了或服务器暂时出错，请再试一次。" }} />,
    );
    expect(screen.getByRole("alert").textContent).toBe(
      "没加入成功。网络断了或服务器暂时出错，请再试一次。",
    );
  });

  it("未登录页如实说明令牌只保存在当前标签页", () => {
    render(<JoinView state={{ kind: "signed-out" }} />);
    expect(screen.getByText(/只保存在当前标签页/)).toBeTruthy();
  });

  it("链接无效时提供粘贴新链接的入口，不显示团队名", () => {
    render(<JoinView state={{ kind: "invalid" }} />);
    expect(screen.getByRole("heading", { name: "这个邀请链接用不了" })).toBeTruthy();
    expect(screen.getByLabelText("拿到新链接后粘贴到这里")).toBeTruthy();
  });
});

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * EA-20 公司背景与术语页（states.md §0，架构师 PR #30 验收 1–6 的前端部分）：
 * 只提交改过的字段、字数按 Unicode 字符计并先去首尾空白、超限不发请求并聚焦第一个超限字段、
 * 保存带 request_id、结果不明确按编号查询、查询也失败时“重新确认”只查询不重发、成员只读。
 * 只替换接口边界（apiRequest），页面、team-api、submission 都是真的。
 */

type Call = { path: string; method: string; body: Record<string, unknown> | null };
const calls: Call[] = [];
type Handler = (call: Call) => unknown;
let handlers: Record<string, Handler[]> = {};

class FakeApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly requestId?: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

vi.mock("@/lib/api-client", () => ({
  ApiError: FakeApiError,
  resetMembership: () => undefined,
  apiRequest: vi.fn(async (path: string, init: RequestInit = {}) => {
    const call: Call = {
      path,
      method: (init.method ?? "GET").toUpperCase(),
      body: init.body ? JSON.parse(String(init.body)) : null,
    };
    calls.push(call);
    const key = `${call.method} ${path}`;
    const next = handlers[key]?.shift();
    if (!next) throw new Error(`unexpected ${key}`);
    return next(call);
  }),
}));

vi.mock("../shell/shell-provider", () => ({
  useShell: () => ({ refused: false, goLogin: () => undefined }),
}));
const { CompanyPage, changedFields } = await import("./company-page");
const { ApiError } = await import("@/lib/api-client");

const TEAM = {
  id: "t-1",
  name: "Nordwind",
  company_name: "",
  company_background: "宁波家居用品出口。",
  product_glossary: "竹制砧板",
  updated_at: "2026-12-23T08:00:00Z",
  can_edit: true,
};

function on(key: string, ...items: Handler[]) {
  (handlers[key] ??= []).push(...items);
}
const ok = (body: unknown) => () => body;
const fail =
  (status: number, message = "x") =>
  () => {
    throw new ApiError(message, status);
  };
const patches = () => calls.filter((c) => c.method === "PATCH" && c.path === "/team");

beforeEach(() => {
  calls.length = 0;
  handlers = {};
});
afterEach(cleanup);

describe("公司背景与术语页", () => {
  it("只提交改过的字段，带 request_id；保存后显示服务器存下的值和“已保存”", async () => {
    on("GET /team", ok(TEAM));
    on("PATCH /team", (call) => ({ ...TEAM, company_name: call.body?.company_name as string }));
    render(<CompanyPage />);
    const name = await screen.findByLabelText("公司英文名");
    await userEvent.type(name, "  Nordwind Trading  ");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("已保存");
    expect(patches()).toHaveLength(1);
    const body = patches()[0].body!;
    expect(Object.keys(body).sort()).toEqual(["company_name", "request_id"]);
    expect(body.company_name).toBe("Nordwind Trading");
    expect(String(body.request_id)).toMatch(/^[0-9a-f-]{36}$/);
    expect((name as HTMLInputElement).value).toBe("Nordwind Trading");
  });

  it("保存被拒绝、回答读不懂：不叫用户刷新，修改还在", async () => {
    on("GET /team", ok(TEAM));
    on("PATCH /team", fail(403, "出了点问题，请刷新页面再试。"));
    render(<CompanyPage />);
    const name = await screen.findByLabelText<HTMLInputElement>("公司英文名");
    await userEvent.type(name, "Nordwind Trading");
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("服务暂时不可用，请稍后再试。")).toBeTruthy();
    expect(document.body.textContent).not.toContain("刷新");
    expect(name.value).toBe("Nordwind Trading");
  });

  it("末尾多敲回车不算修改；去掉首尾空白后比较", () => {
    const saved = { company_name: "", company_background: "a", product_glossary: "b" };
    expect(changedFields({ ...saved, company_background: "a\n\n" }, saved)).toEqual({});
    expect(changedFields({ ...saved, product_glossary: "" }, saved)).toEqual({
      product_glossary: "",
    });
  });

  it("超限输入时就提示；保存不禁用，点了不发请求，焦点落到第一个超限的字段", async () => {
    on("GET /team", ok(TEAM));
    render(<CompanyPage />);
    const background = await screen.findByLabelText("公司介绍");
    fireEvent.change(background, { target: { value: "字".repeat(5326) } });
    expect(screen.getByText("最多 5000 个字，现在多了 326 个。")).toBeTruthy();
    expect(background.getAttribute("aria-invalid")).toBe("true");
    const save = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await userEvent.click(save);
    expect(patches()).toHaveLength(0);
    expect(document.activeElement).toBe(background);
    // 删到上限内马上去掉。
    fireEvent.change(background, { target: { value: "字".repeat(5000) + "\n\n" } });
    expect(screen.queryByText(/现在多了/)).toBeNull();
  });

  it("199 个字符加一个表情符号的公司英文名可以保存（按 Unicode 字符计）", async () => {
    on("GET /team", ok(TEAM));
    on("PATCH /team", (call) => ({ ...TEAM, company_name: call.body?.company_name as string }));
    render(<CompanyPage />);
    const name = await screen.findByLabelText("公司英文名");
    fireEvent.change(name, { target: { value: "A".repeat(199) + "😀" } });
    expect(screen.queryByText(/现在多了/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("已保存");
    expect(patches()).toHaveLength(1);
  });

  it("没有回应 → 按编号查询；查询也失败 → “重新确认”只查询、不重发；确认已处理后重新读取", async () => {
    on("GET /team", ok(TEAM), ok({ ...TEAM, company_name: "Saved Ltd" }));
    on("PATCH /team", fail(0, "网络不通"));
    on("POST /sync/receipts", fail(0, "网络不通"), (call) => ({
      accepted: call.body?.client_ids,
    }));
    render(<CompanyPage />);
    const name = await screen.findByLabelText("公司英文名");
    fireEvent.change(name, { target: { value: "Saved Ltd" } });
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("没能确认是否保存成功")).toBeTruthy();
    expect(screen.getByText(/连接不上，请检查网络后重新确认。你的修改还在这一页。/)).toBeTruthy();
    const recheck = screen.getByRole("button", { name: "重新确认" });
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    const id = patches()[0].body!.request_id;
    await userEvent.click(recheck);
    await screen.findByText("已保存");
    expect(patches()).toHaveLength(1); // 只查询，不重新提交
    const queries = calls.filter((c) => c.path === "/sync/receipts");
    expect(queries.map((q) => q.body?.client_ids)).toEqual([[id], [id]]);
    expect((screen.getByLabelText("公司英文名") as HTMLInputElement).value).toBe("Saved Ltd");
  });

  it("确认没有处理 → “没保存成功，请再试一次。”，再点“保存”复用同一个编号", async () => {
    on("GET /team", ok(TEAM));
    on("PATCH /team", fail(503), (call) => ({ ...TEAM, company_name: call.body?.company_name }));
    on("POST /sync/receipts", ok({ accepted: [] }));
    render(<CompanyPage />);
    fireEvent.change(await screen.findByLabelText("公司英文名"), { target: { value: "Retry" } });
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("没保存成功，请再试一次。")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "保存" }));
    await screen.findByText("已保存");
    const [first, second] = patches();
    expect(second.body!.request_id).toBe(first.body!.request_id);
  });

  it("普通成员：只读，没有“保存”，没填的公司英文名显示“未填写”，列出管理员", async () => {
    on("GET /team", ok({ ...TEAM, can_edit: false }));
    on(
      "GET /team/members",
      ok({
        can_manage: false,
        admin_count: 1,
        items: [
          { user_id: "a", display_name: "陈一", role: "admin", is_me: false },
          { user_id: "b", display_name: "李强", role: "member", is_me: true },
        ],
      }),
    );
    render(<CompanyPage />);
    expect(await screen.findByText("只有管理员能修改。AI 整理时会参考这里的内容。")).toBeTruthy();
    expect(screen.getByText("未填写")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    await waitFor(() => expect(screen.getByText("陈一")).toBeTruthy());
    expect(screen.queryByText("李强")).toBeNull();
  });

  it("读取失败只显示出错和“重新读取”，不同时显示“正在读取…”", async () => {
    on("GET /team", fail(0, "网络不通"), ok(TEAM));
    render(<CompanyPage />);
    expect(await screen.findByText("没有读取到公司背景与术语。")).toBeTruthy();
    expect(screen.queryByText("正在读取…")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "重新读取" }));
    expect(await screen.findByLabelText("公司英文名")).toBeTruthy();
  });
});

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* EA-10 发件人资料页：只提交改过的字段；结果不明确时重新读取 /profile 比对（架构师 2026-12-25）。 */

const api = vi.fn();
class FakeApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
  }
}
vi.mock("@/lib/api-client", () => ({
  ApiError: FakeApiError,
  resetMembership: () => undefined,
  apiRequest: api,
}));
// 外壳只用到“告诉外壳英文姓名”这一项（首页提示卡据此消失，EA-21）。
const noteSenderName = vi.fn();
vi.mock("../shell/shell-provider", () => ({ useShell: () => ({ noteSenderName }) }));
const { SenderPage } = await import("./sender-page");

const EMPTY = { sender_name: "", email_signature: "" };
const name = () => screen.getByLabelText("英文姓名") as HTMLInputElement;
const signature = () => screen.getByLabelText("签名") as HTMLTextAreaElement;
const type = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "保存" }));
const patches = () =>
  api.mock.calls
    .filter(([, init]) => init?.method === "PATCH")
    .map(([, init]) => JSON.parse(init.body));

async function show(row: object = EMPTY) {
  api.mockResolvedValueOnce(row);
  render(<SenderPage />);
  await screen.findByLabelText("英文姓名");
}
beforeEach(() => api.mockReset());
afterEach(cleanup);

describe("发件人资料页", () => {
  it("读到和保存后的英文姓名都告诉外壳：首页“填写发件人资料”提示卡据此消失（EA-21）", async () => {
    await show();
    expect(noteSenderName).toHaveBeenLastCalledWith("");
    type(name(), "Amy Wang");
    api.mockResolvedValueOnce({ sender_name: "Amy Wang", email_signature: "" });
    save();
    await screen.findByText("已保存");
    expect(noteSenderName).toHaveBeenLastCalledWith("Amy Wang");
  });

  it("去首尾空白后只提交改过的字段，旧的超长签名不影响保存姓名", async () => {
    const old = { sender_name: "", email_signature: "a".repeat(600) };
    await show(old);
    type(name(), "  Amy Wang ");
    api.mockResolvedValueOnce({ ...old, sender_name: "Amy Wang" });
    save();
    await screen.findByText("已保存");
    expect(patches()).toEqual([{ sender_name: "Amy Wang" }]);
    expect(name().value).toBe("Amy Wang");
  });

  it("可以清空保存", async () => {
    await show({ sender_name: "Amy", email_signature: "Sales" });
    type(signature(), " \n");
    api.mockResolvedValueOnce({ sender_name: "Amy", email_signature: "" });
    save();
    await screen.findByText("已保存");
    expect(patches()).toEqual([{ email_signature: "" }]);
  });

  it("改过的字段超限：输入时提示，不发请求，焦点落到该字段", async () => {
    await show();
    type(name(), "a".repeat(112));
    expect(screen.getByText("最多 100 个字符，现在多了 12 个。")).toBeTruthy();
    type(signature(), "😀".repeat(501));
    expect(screen.getByText("最多 500 个字符，现在多了 1 个。")).toBeTruthy();
    save();
    expect(document.activeElement).toBe(name());
    expect(patches()).toEqual([]);
  });

  it("结果不明确：重新读取，值和发出的一样就算已保存", async () => {
    await show();
    type(name(), "Amy");
    api.mockRejectedValueOnce(new FakeApiError("x", 503));
    api.mockResolvedValue({ ...EMPTY, sender_name: "Amy" });
    save();
    await screen.findByText("已保存");
    expect(patches()).toHaveLength(1);
  });

  it("重新读取的值不一样：没保存成功，修改还在，可以再保存", async () => {
    await show();
    type(name(), "Amy");
    api.mockRejectedValueOnce(new FakeApiError("x", 0));
    api.mockResolvedValueOnce(EMPTY);
    save();
    await screen.findByText("没保存成功，请再试一次。");
    expect(name().value).toBe("Amy");
    expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();
  });

  it("重新读取也失败：“重新确认”只读取，不重新提交", async () => {
    await show();
    type(name(), "Amy");
    api.mockRejectedValueOnce(new FakeApiError("x", 0));
    api.mockRejectedValueOnce(new FakeApiError("x", 0));
    save();
    await screen.findByText("没能确认是否保存成功");
    api.mockResolvedValue({ ...EMPTY, sender_name: "Amy" });
    fireEvent.click(screen.getByRole("button", { name: "重新确认" }));
    await screen.findByText("已保存");
    expect(patches()).toHaveLength(1);
  });

  it("读取中“保存”禁用；读取失败没有“保存”，重新读取后出现表单", async () => {
    let fail: (reason: unknown) => void = () => undefined;
    api.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    render(<SenderPage />);
    expect(screen.getByText("正在读取…")).toBeTruthy();
    expect((screen.getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);
    fail(new FakeApiError("x", 0));
    await screen.findByText("读取不到发件人资料");
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    api.mockResolvedValueOnce(EMPTY);
    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));
    await screen.findByLabelText("英文姓名");
  });
});

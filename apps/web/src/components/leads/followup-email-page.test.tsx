import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DataFlow } from "@/content/data-use-notice";

/* EA-10 邮件页（Designer 2026-12-25 定稿）。只替换接口、外壳和“打开邮箱”，页面和文字拼接是真的。 */

const api = vi.fn();
const openMailApp = vi.fn();
let canEdit = false;
let dataFlow: DataFlow | undefined;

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
vi.mock("@/lib/api-client", () => ({ ApiError: FakeApiError, apiRequest: api }));
vi.mock("@/lib/followup-email", async (original) => ({
  ...(await original<object>()),
  openMailApp,
}));
vi.mock("../shell/shell-provider", () => ({
  useShell: () => ({ me: { team: { can_edit: canEdit }, data_flow: dataFlow } }),
}));

const { FollowupEmailPage } = await import("./followup-email-page");

const EMAIL = {
  to: "lena@example.com",
  subject: "Follow-up on boxes",
  body: "Dear Lena Vogt,\n\nThank you.\n\nBest regards,\nAmy Wang\nNordwind Trading\nSales",
  placeholders: [] as string[],
  used_fields: ["contact_name", "product"],
};
const INCOMPLETE = {
  ...EMAIL,
  body: "Hello,\n\nThank you.\n\nBest regards,\n[Your Name]\n[Company Name]\n[Your Signature]",
  placeholders: ["[Your Name]", "[Company Name]", "[Your Signature]"],
};
const writeText = vi.fn();
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

async function show(email: object = EMAIL) {
  api.mockResolvedValue(email);
  render(<FollowupEmailPage leadId="lead-1" />);
  await screen.findByText("Follow-up on boxes");
}

beforeEach(() => {
  api.mockReset();
  openMailApp.mockReset();
  writeText.mockReset().mockResolvedValue(undefined);
  canEdit = false;
  dataFlow = undefined;
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(cleanup);

describe("邮件页", () => {
  it("打开时只生成一次（严格模式也是），生成中三个按钮禁用", async () => {
    let finish: (value: object) => void = () => undefined;
    api.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    render(
      <StrictMode>
        <FollowupEmailPage leadId="lead-1" />
      </StrictMode>,
    );
    expect(screen.getByText("正在根据已确认资料写草稿，大约 10 秒")).toBeTruthy();
    for (const name of ["重新生成", "复制全文", "用手机邮箱打开"])
      expect(button(name).disabled).toBe(true);
    finish(EMAIL);
    await screen.findByText("Follow-up on boxes");
    expect(api).toHaveBeenCalledTimes(1);
    expect(api.mock.calls[0][0]).toBe("/leads/lead-1/followup-email");
  });

  it("资料齐全时没有提醒块；重新生成回到生成中并换成新的一封", async () => {
    await show();
    expect(screen.queryByText(/还差/)).toBeNull();
    expect(screen.getByText(/只用了已确认资料里的：联系人、产品。/)).toBeTruthy();
    api.mockResolvedValue({ ...EMAIL, subject: "Second" });
    fireEvent.click(button("重新生成"));
    expect(screen.queryByText("Follow-up on boxes")).toBeNull();
    await screen.findByText("Second");
  });

  it("缺资料：普通成员只能去填自己的，公司名请管理员填", async () => {
    await show(INCOMPLETE);
    expect(screen.getByText("还差 3 项发件人资料")).toBeTruthy();
    expect(screen.getByText(/没填：英文姓名、签名、公司英文名。/)).toBeTruthy();
    expect(screen.getByText(/公司英文名请管理员填写。/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "去填写" }).getAttribute("href")).toBe("/me/sender");
    expect(screen.queryByRole("link", { name: "填公司英文名" })).toBeNull();
    expect(document.querySelectorAll("mark")).toHaveLength(3);
  });

  it("只缺公司名的管理员：只有“填公司英文名”", async () => {
    canEdit = true;
    await show({
      ...EMAIL,
      body: EMAIL.body.replace("Nordwind Trading", "[Company Name]"),
      placeholders: ["[Company Name]"],
    });
    expect(screen.queryByRole("link", { name: "去填写" })).toBeNull();
    expect(screen.queryByText(/请管理员填写/)).toBeNull();
    expect(screen.getByRole("link", { name: "填公司英文名" }).getAttribute("href")).toBe(
      "/me/company",
    );
  });

  it("只缺客户邮箱：不出提醒块，To 下面说明", async () => {
    await show({ ...EMAIL, to: null });
    expect(screen.queryByText(/还差/)).toBeNull();
    expect(screen.getByText("[Customer Email]")).toBeTruthy();
    expect(screen.getByText("客户资料里没有邮箱")).toBeTruthy();
  });

  it("复制：成功、还有占位符、失败时选中全文", async () => {
    await show();
    fireEvent.click(button("复制全文"));
    await screen.findByText("已复制，可以粘贴到邮箱或微信");
    expect(writeText).toHaveBeenCalledWith(`Subject: ${EMAIL.subject}\n\n${EMAIL.body}`);
    cleanup();

    await show(INCOMPLETE);
    fireEvent.click(button("复制全文"));
    await screen.findByText("已复制。还有 3 处方括号 [ ] 没填，发出前请改掉。");
    cleanup();

    writeText.mockRejectedValue(new Error("denied"));
    await show();
    fireEvent.click(button("复制全文"));
    await screen.findByText("没能自动复制，已帮你选中全文，请长按复制。");
    const selected = String(window.getSelection());
    expect(selected).toContain("Follow-up on boxes");
    expect(selected).toContain("Nordwind Trading");
    expect(selected).not.toContain("lena@example.com");
  });

  it("复制失败的提示：选中还在就留着，取消选中后消失", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    await show();
    fireEvent.click(button("复制全文"));
    const text = "没能自动复制，已帮你选中全文，请长按复制。";
    await screen.findByText(text);
    vi.useFakeTimers();
    act(() => void vi.advanceTimersByTime(6000));
    vi.useRealTimers();
    fireEvent(document, new Event("selectionchange"));
    expect(screen.getByText(text)).toBeTruthy();
    window.getSelection()!.removeAllRanges();
    fireEvent(document, new Event("selectionchange"));
    expect(screen.queryByText(text)).toBeNull();
  });

  it("没有剪贴板接口（局域网 http）也按复制失败处理", async () => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    await show();
    fireEvent.click(button("复制全文"));
    await screen.findByText("没能自动复制，已帮你选中全文，请长按复制。");
  });

  it("打开邮箱：短的带正文，不动剪贴板", async () => {
    await show();
    fireEvent.click(button("用手机邮箱打开"));
    expect(openMailApp.mock.calls[0][0]).toContain("&body=Dear");
    expect(writeText).not.toHaveBeenCalled();
  });

  it("正文太长：同一次点按里复制并打开，结果写在操作栏上方，不自动消失", async () => {
    const long = { ...EMAIL, body: "a".repeat(2000) };
    const COPIED = "已经复制好，到邮箱里粘贴。";
    await show(long);
    fireEvent.click(button("用手机邮箱打开"));
    // 点按的同一刻就都发起了，不等复制的结果（等了之后浏览器可能不再算用户点按）。
    expect(writeText).toHaveBeenCalledWith(long.body);
    expect(openMailApp).toHaveBeenCalledTimes(1);
    expect(openMailApp.mock.calls[0][0]).not.toContain("body=");
    const banner = (await screen.findByText(COPIED)).closest("[data-tone]")!;
    expect(banner.getAttribute("data-tone")).toBe("info");
    expect(banner.textContent).toContain("正文太长，没有带进邮箱。");
    fireEvent.click(button("复制全文"));
    await screen.findByText("已复制，可以粘贴到邮箱或微信");
    expect(screen.queryByText(COPIED)).toBeNull();
  });

  it("正文太长、复制失败：邮箱照样打开，红色提示；重新生成时去掉", async () => {
    const FAILED = "点“复制全文”，再到邮箱里粘贴。";
    writeText.mockRejectedValue(new Error("denied"));
    await show({ ...EMAIL, body: "a".repeat(2000) });
    fireEvent.click(button("用手机邮箱打开"));
    const banner = (await screen.findByText(FAILED)).closest("[data-tone]")!;
    expect(banner.getAttribute("data-tone")).toBe("alert");
    expect(banner.textContent).toContain("正文太长，没有带进邮箱，也没复制成功。");
    expect(openMailApp).toHaveBeenCalledTimes(1);
    fireEvent.click(button("重新生成"));
    expect(screen.queryByText(FAILED)).toBeNull();
    await screen.findByText("Follow-up on boxes");
  });

  it("复制还没有结果就重新生成：旧的结果不再显示", async () => {
    let finish = () => {};
    writeText.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    await show({ ...EMAIL, body: "a".repeat(2000) });
    fireEvent.click(button("用手机邮箱打开"));
    fireEvent.click(button("重新生成"));
    await screen.findByText("Follow-up on boxes");
    await act(async () => finish());
    expect(screen.queryByText(/没有带进邮箱/)).toBeNull();
  });

  it("失败：说明原因，底部按钮不显示，再试一次重新生成", async () => {
    api.mockRejectedValue(new FakeApiError("x", 503, undefined, "EMAIL_GENERATION_TIMEOUT"));
    render(<FollowupEmailPage leadId="lead-1" />);
    await screen.findByText("草稿没写出来");
    expect(screen.getByText("AI 服务暂时没响应。客户资料没有任何改动。")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "复制全文" })).toBeNull();
    api.mockResolvedValue(EMAIL);
    fireEvent.click(button("再试一次"));
    await screen.findByText("Follow-up on boxes");
  });

  it("写得太频繁（429）：失败页写请过一分钟再试，按钮一直能点，再按还是同一句", async () => {
    api.mockRejectedValue(new FakeApiError("服务器的说法", 429, undefined, "RATE_LIMITED"));
    render(<FollowupEmailPage leadId="lead-1" />);
    const sentence = "写得太频繁了，请过一分钟再试。客户资料没有任何改动。";
    await screen.findByText(sentence);
    expect(screen.getByText("草稿没写出来")).toBeTruthy();
    expect(button("再试一次").disabled).toBe(false);
    fireEvent.click(button("再试一次"));
    await screen.findByText(sentence);
    expect(api).toHaveBeenCalledTimes(2);
    expect(button("再试一次").disabled).toBe(false);
  });

  it("重新生成时太频繁（429）：原来的草稿还在，能复制；再生成成功后提示消失", async () => {
    await show();
    api.mockRejectedValue(new FakeApiError("x", 429));
    fireEvent.click(button("重新生成"));
    await screen.findByText("写得太频繁了，请过一分钟再试。");
    expect(screen.getByText("Follow-up on boxes")).toBeTruthy();
    expect(screen.queryByText("草稿没写出来")).toBeNull();
    for (const name of ["重新生成", "复制全文", "用手机邮箱打开"])
      expect(button(name).disabled).toBe(false);
    api.mockResolvedValue({ ...EMAIL, subject: "Second" });
    fireEvent.click(button("重新生成"));
    await screen.findByText("Second");
    expect(screen.queryByText(/太频繁/)).toBeNull();
  });

  // 200 但读不懂（例如展馆 Wi-Fi 的登录页）：apiRequest 读不出 JSON 时返回 null。
  it.each([
    ["不是 JSON", null],
    ["别的 JSON", { status: "ok" }],
    ["缺字段", { ...EMAIL, used_fields: undefined }],
  ])("第一次生成回 200 但读不懂（%s）：按生成失败处理，可以再试", async (_name, body) => {
    api.mockResolvedValue(body);
    render(<FollowupEmailPage leadId="lead-1" />);
    await screen.findByText("草稿没写出来");
    expect(screen.getByText("出了点问题，请刷新页面再试。")).toBeTruthy();
    api.mockResolvedValue(EMAIL);
    fireEvent.click(button("再试一次"));
    await screen.findByText("Follow-up on boxes");
  });

  const KEPT = "没能重新生成，原来的草稿还在";
  // 横幅里的说法比整页短；读不懂时不叫人刷新，刷新会丢掉草稿（Designer 2026-12-25）。
  const AI = "AI 服务暂时没响应。";
  it.each([
    [
      "没有回应",
      new FakeApiError("x", 0, undefined, "NETWORK"),
      "连接不上，请检查网络后再试一次。",
    ],
    ["超时", new FakeApiError("x", 0, undefined, "TIMEOUT"), "连接超时，请再试一次。"],
    ["5xx", new FakeApiError("x", 502), "服务暂时不可用，请稍后再试。"],
    ["模型超时", new FakeApiError("x", 503, undefined, "EMAIL_GENERATION_TIMEOUT"), AI],
    ["模型报错", new FakeApiError("x", 503, undefined, "EMAIL_GENERATION_FAILED"), AI],
    [
      "没有配置",
      new FakeApiError("x", 503, undefined, "EMAIL_MODEL_NOT_CONFIGURED"),
      "AI 服务暂时用不了，请稍后再试。",
    ],
    ["200 但读不懂", null, "服务暂时不可用，请稍后再试。"],
  ])("重新生成失败（%s）：原来的草稿还在，红色横幅写原因", async (_name, failure, reason) => {
    await show();
    if (failure) api.mockRejectedValue(failure);
    else api.mockResolvedValue(null);
    fireEvent.click(button("重新生成"));
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toBe(KEPT + reason);
    expect(screen.getByText("Follow-up on boxes")).toBeTruthy();
    expect(screen.queryByText("草稿没写出来")).toBeNull();
    for (const name of ["重新生成", "复制全文", "用手机邮箱打开"])
      expect(button(name).disabled).toBe(false);
  });

  it.each(["复制全文", "用手机邮箱打开", "重新生成"])(
    "重新生成失败的横幅：点“%s”后去掉",
    async (name) => {
      await show();
      api.mockRejectedValueOnce(new FakeApiError("x", 0, undefined, "NETWORK"));
      fireEvent.click(button("重新生成"));
      await screen.findByText(KEPT);
      fireEvent.click(button(name));
      await waitFor(() => expect(button("复制全文").disabled).toBe(false));
      expect(screen.queryByText(KEPT)).toBeNull();
    },
  );

  it.each([409, 404])("重新生成时 %d：草稿不能用了，仍是整页，之后也不放回来", async (status) => {
    await show();
    api.mockRejectedValue(new FakeApiError("服务器的原因", status));
    fireEvent.click(button("重新生成"));
    await screen.findByText("服务器的原因");
    expect(screen.queryByText("Follow-up on boxes")).toBeNull();
    expect(screen.queryByText(KEPT)).toBeNull();
    if (status === 409) return;
    api.mockRejectedValue(new FakeApiError("x", 0, undefined, "NETWORK"));
    fireEvent.click(button("再试一次"));
    await screen.findByText("草稿没写出来");
    expect(screen.queryByText("Follow-up on boxes")).toBeNull();
  });

  it("明确拒绝（409）：显示服务器的原因，只能回到客户资料，不能再试", async () => {
    const reason = "资料确认后才能写跟进邮件，因为邮件只用已确认的内容。";
    api.mockRejectedValue(new FakeApiError(reason, 409, undefined, "LEAD_NOT_CONFIRMED"));
    render(<FollowupEmailPage leadId="lead-1" />);
    await screen.findByText("草稿没写出来");
    expect(screen.getByText(reason)).toBeTruthy();
    expect(screen.getByRole("link", { name: "回到客户资料" }).getAttribute("href")).toBe(
      "/leads/lead-1",
    );
    expect(screen.queryAllByRole("button")).toEqual([]);
  });

  it("客户已删除：照客户详情的写法只显示原因", async () => {
    api.mockRejectedValue(new FakeApiError("请求的资源不存在。", 404, undefined, "NOT_FOUND"));
    render(<FollowupEmailPage leadId="lead-1" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("请求的资源不存在。"));
    expect(screen.queryByText("草稿没写出来")).toBeNull();
  });

  it("草稿下面一直写明资料发给谁：跟着 data_flow 的文字整理一项走，换服务商就换", async () => {
    // 语音转写是另一家：不能拿错。
    const flow = (name: string, outside: boolean, recipient = "third_party") =>
      ({
        transcription: { recipient: "third_party", name: "转写公司", outside_mainland_china: true },
        extraction: { recipient, name, outside_mainland_china: outside },
      }) as DataFlow;
    const line = () => screen.getByText(/^只用了已确认/).textContent;

    dataFlow = flow("OpenRouter", true);
    await show(EMAIL);
    expect(line()).toContain(
      "这些资料会发给 OpenRouter 来写草稿。这家服务商在中国大陆以外，内容会传到境外。",
    );
    cleanup();
    dataFlow = flow("DeepSeek", false);
    await show(EMAIL);
    expect(line()).toMatch(/这些资料会发给 DeepSeek 来写草稿。$/);
    cleanup();
    dataFlow = flow("", false, "own_server");
    await show(EMAIL);
    expect(line()).not.toContain("发给");
    cleanup();
    dataFlow = undefined;
    await show(EMAIL);
    expect(line()).toMatch(/这些资料会发给文字整理的服务商来写草稿。$/);
  });
});

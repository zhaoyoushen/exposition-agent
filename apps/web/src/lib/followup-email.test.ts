import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", async () => ({
  ApiError: class extends Error {
    constructor(
      message: string,
      readonly status: number,
      readonly requestId?: string,
      readonly code?: string,
    ) {
      super(message);
    }
  },
}));

const { ApiError } = await import("@/lib/api-client");
const { copyText, emailFailureText, mailtoUrl, MAILTO_MAX_CHARS, openPlan, usedFieldsText } =
  await import("./followup-email");

const EMAIL = {
  to: "a+b@example.com",
  subject: "Bags & boxes?",
  body: "Dear Lena Vogt,\n\nThank you.\n\nBest regards,\n[Your Name]",
  placeholders: ["[Your Name]"],
  used_fields: ["contact_name", "company"],
};

describe("mailto", () => {
  it("换行写成 %0D%0A，特殊字符不会截断或多出参数", () => {
    const url = mailtoUrl(EMAIL, true);
    expect(url).toContain("%0D%0A%0D%0AThank%20you.");
    const params = new URL(url).searchParams;
    expect([...params.keys()]).toEqual(["subject", "body"]);
    expect(params.get("subject")).toBe("Bags & boxes?");
    expect(params.get("body")).toBe(EMAIL.body.replaceAll("\n", "\r\n"));
    expect(url.startsWith("mailto:a%2Bb%40example.com?")).toBe(true);
  });

  it("客户没有邮箱时收件人留空", () => {
    expect(mailtoUrl({ ...EMAIL, to: null }, true).startsWith("mailto:?subject=")).toBe(true);
  });

  it("按编码后的整个网址计：正好 1800 带正文，1801 先复制、只带收件人和主题", () => {
    const base = mailtoUrl({ ...EMAIL, body: "" }, true).length;
    const at = (chars: number) => ({ ...EMAIL, body: "a".repeat(chars - base) });
    expect(MAILTO_MAX_CHARS).toBe(1800);
    expect(openPlan(at(1800)).copyBody).toBe(false);
    const long = openPlan(at(1801));
    expect(long.copyBody).toBe(true);
    expect(long.url).not.toContain("body=");
    // 编码前很短、编码后超限的也算超限。
    expect(openPlan({ ...EMAIL, body: "é".repeat(320) }).copyBody).toBe(true);
  });
});

describe("文字", () => {
  it("复制内容：主题一行、空一行、正文，不含收件人", () => {
    expect(copyText(EMAIL)).toBe(`Subject: Bags & boxes?\n\n${EMAIL.body}`);
  });

  it("列出用到的字段；没有时用不列字段的说法", () => {
    expect(usedFieldsText(["contact_name", "follow_up_date", "unknown"])).toBe(
      "只用了已确认资料里的：联系人、跟进日期。不会写进记录里没有的事实。",
    );
    expect(usedFieldsText([])).toBe("只用了已确认的资料，不会写进记录里没有的事实。");
  });

  it.each([
    [503, "EMAIL_GENERATION_TIMEOUT", "AI 服务暂时没响应。客户资料没有任何改动。"],
    [503, "EMAIL_GENERATION_FAILED", "AI 服务暂时没响应。客户资料没有任何改动。"],
    [503, "EMAIL_MODEL_NOT_CONFIGURED", "AI 服务暂时用不了，请稍后再试。客户资料没有任何改动。"],
    [500, "INTERNAL_ERROR", "服务暂时不可用，请稍后再试。"],
    [0, "TIMEOUT", "连接超时，请再试一次。"],
    [0, "NETWORK", "连接不上，请检查网络后再试一次。"],
    [409, "LEAD_NOT_CONFIRMED", "服务器给的原因"],
  ])("失败原因 %s %s", (status, code, text) => {
    expect(emailFailureText(new ApiError("服务器给的原因", status, undefined, code))).toBe(text);
  });
});

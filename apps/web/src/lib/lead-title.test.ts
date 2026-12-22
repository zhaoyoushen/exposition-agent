import { describe, expect, it } from "vitest";
import { formatShortTime, leadTitle } from "./lead-title";

const empty = { contact_name: null, company: null };

describe("leadTitle", () => {
  it("姓名和公司都有时用“姓名 · 公司”", () => {
    expect(leadTitle({ contact_name: "Lena Vogt", company: "Nordlicht" }, null)).toBe(
      "Lena Vogt · Nordlicht",
    );
  });

  it("先取草稿，草稿字段为空或空白时再取已确认资料", () => {
    expect(
      leadTitle({ contact_name: "  ", company: "新公司" }, { contact_name: "John", company: "旧" }),
    ).toBe("John · 新公司");
  });

  it("只有一项时只显示那一项", () => {
    expect(leadTitle(null, { contact_name: null, company: "Casa Brisa" })).toBe("Casa Brisa");
  });

  it("都没有时显示“未命名客户”加展会当地时间", () => {
    expect(leadTitle(empty, null, "2026-03-12T09:14:00Z", "Europe/Paris")).toBe(
      "未命名客户 · 03-12 10:14",
    );
    expect(leadTitle(null, null)).toBe("未命名客户");
  });

  it("时间无效时不显示时间", () => {
    expect(formatShortTime("not-a-date")).toBe("");
    expect(leadTitle(null, null, "not-a-date")).toBe("未命名客户");
  });
});

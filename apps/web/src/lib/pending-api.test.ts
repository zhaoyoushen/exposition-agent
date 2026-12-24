import { describe, expect, it, vi } from "vitest";
import { customerLabel, type CustomerRow } from "./pending-api";

vi.mock("./api-client", () => ({ apiRequest: vi.fn() }));

function row(id: string, values: Partial<CustomerRow>): CustomerRow {
  return {
    id,
    exhibition_id: "fair-1",
    exhibition_name: "法兰克福春季家居展",
    conversation_id: `c-${id}`,
    version: 1,
    confirmed_data: null,
    draft: null,
    messages: [],
    older_messages_before: null,
    processing: { state: "idle" } as CustomerRow["processing"],
    ...values,
  };
}

/** EA-14 第 2 条：没有名字也没有公司的客户写“未命名客户 · 记录时间”，两位能分开，不显示 ID。 */
describe("customerLabel", () => {
  it("两位没有名字和公司的客户：两个不同的标签，都没有 ID", () => {
    const a = row("1ead0000-0000-4000-8000-0000000000a1", {
      first_captured_at: "2026-03-12T08:14:00Z",
    });
    const b = row("1ead0000-0000-4000-8000-0000000000b2", {
      first_captured_at: null,
      created_at: "2026-03-12T09:41:00Z",
    });
    const labels = [customerLabel(a, "Europe/Berlin"), customerLabel(b, "Europe/Berlin")];
    expect(labels).toEqual(["未命名客户 · 03-12 09:14", "未命名客户 · 03-12 10:41"]);
    for (const label of labels) expect(label).not.toMatch(/1ead0000/);
  });

  it("有联系人或公司：照旧写名字（草稿优先）", () => {
    expect(
      customerLabel(
        row("x", {
          confirmed_data: { contact_name: "Lena Vogt", company: "Nordlicht GmbH" } as never,
          first_captured_at: "2026-03-12T08:14:00Z",
        }),
      ),
    ).toBe("Lena Vogt · Nordlicht GmbH");
  });
});

import { describe, expect, it } from "vitest";
import { countChars, excessChars, limitMessage } from "./text-limits";

describe("text limits", () => {
  it("counts Unicode code points, not UTF-16 units", () => {
    expect("😀".length).toBe(2);
    expect(countChars("😀")).toBe(1);
    expect(countChars("中文ab")).toBe(4);
  });

  it("trims leading and trailing whitespace before counting by default", () => {
    expect(countChars("  ab \n\n")).toBe(2);
    expect(countChars("  ab \n", false)).toBe(6);
    // 中间的空格和换行照算。
    expect(countChars(" a b\nc ")).toBe(5);
  });

  it("accepts 199 characters plus an emoji as a 200-character company name (architect e1023)", () => {
    expect(excessChars("A".repeat(199) + "😀", 200)).toBe(0);
    expect(limitMessage("A".repeat(199) + "😀", 200, "字符")).toBe("");
  });

  it("accepts a 5000-character background followed by newlines (architect e1023)", () => {
    expect(limitMessage("字".repeat(5000) + "\n\n\n", 5000)).toBe("");
  });

  it("states the limit and the excess in the agreed sentence", () => {
    expect(limitMessage("A".repeat(212), 200, "字符")).toBe("最多 200 个字符，现在多了 12 个。");
    expect(limitMessage("字".repeat(5326), 5000)).toBe("最多 5000 个字，现在多了 326 个。");
  });
});

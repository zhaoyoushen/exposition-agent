import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CORRECTED_TITLE, RecorderLine, RecordTitleLine } from "./record-meta";

/*
 * EA-02b（states.md §4.1，样稿 18）：录入人 · 记录时间按展会时区显示；“时间已校正”只在 corrected 时出现。
 * 时间 2026-03-12T09:14:00Z：柏林 10:14、东京 18:14、手机时区无关。
 */
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const MOMENT = "2026-03-12T09:14:00Z";

describe("RecorderLine", () => {
  it("按展会时区显示时间，读屏前缀写明录入人和记录时间", () => {
    render(
      <RecorderLine name="王小雨" capturedAt={MOMENT} corrected={false} timezone="Europe/Berlin" />,
    );
    const line = screen.getByTestId("recorder-line");
    expect(line.textContent).toBe("录入人 王小雨\u00a0· ，记录时间 03-12 10:14");
    expect(line.querySelector('[aria-hidden="true"]')?.textContent).toBe("\u00a0· ");
    expect(screen.queryByText("时间已校正")).toBeNull();
  });

  it("展会时区和手机时区不同：用展会时区", () => {
    render(
      <RecorderLine name="李强" capturedAt={MOMENT} corrected={false} timezone="Asia/Tokyo" />,
    );
    expect(screen.getByTestId("recorder-line").textContent).toContain("03-12 18:14");
  });

  it("被校正时跟灰色标签，带 title，不加 aria-label", () => {
    render(<RecorderLine name="李强" capturedAt={MOMENT} corrected timezone="Europe/Berlin" />);
    const tag = screen.getByText("时间已校正").closest("[data-tone]");
    expect(tag?.getAttribute("data-tone")).toBe("note");
    expect(tag?.getAttribute("title")).toBe(CORRECTED_TITLE);
    expect(tag?.hasAttribute("aria-label")).toBe(false);
  });

  it("没有记录时只写录入人，不写“· —”", () => {
    render(
      <RecorderLine name="陈一" capturedAt={null} corrected={false} timezone="Europe/Berlin" />,
    );
    expect(screen.getByTestId("recorder-line").textContent).toBe("录入人 陈一");
  });
});

describe("RecordTitleLine", () => {
  it("第 N 条 · 录入人 · 时间 时区名；IANA 名可以在“/”后折行", () => {
    render(
      <RecordTitleLine
        sequence={11}
        name="陈一"
        capturedAt={MOMENT}
        corrected
        timezone="America/Argentina/Buenos_Aires"
      />,
    );
    const line = screen.getByTestId("record-title-line");
    expect(line.textContent).toMatch(/^第 11 条 · 陈一 · 03-12 06:14 /);
    expect(screen.getByText("时间已校正")).toBeTruthy();
  });

  it("没有名字时不多写分隔符", () => {
    render(
      <RecordTitleLine
        sequence={2}
        name={undefined}
        capturedAt={MOMENT}
        corrected={false}
        timezone="Europe/Berlin"
      />,
    );
    expect(screen.getByTestId("record-title-line").textContent).toMatch(/^第 2 条 · 03-12 10:14/);
  });
});

describe("RecordTitleLine · 浏览器不支持时区名称", () => {
  it("退回 IANA 名，只在“/”后面可以折行", () => {
    const Original = Intl.DateTimeFormat;
    // 必须是普通函数：页面代码用 new 调用，箭头函数不能被 new。
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locales?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) {
      if (options?.timeZoneName) throw new RangeError("timeZoneName not supported");
      return new Original(locales, options);
    } as unknown as typeof Intl.DateTimeFormat);
    render(
      <RecordTitleLine
        sequence={11}
        name="陈一"
        capturedAt={MOMENT}
        corrected
        timezone="America/Argentina/Buenos_Aires"
      />,
    );
    const line = screen.getByTestId("record-title-line");
    expect(line.textContent).toContain("03-12 06:14 America/Argentina/Buenos_Aires");
    expect(line.querySelectorAll("wbr")).toHaveLength(2);
  });
});

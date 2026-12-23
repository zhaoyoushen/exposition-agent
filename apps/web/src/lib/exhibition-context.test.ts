import { afterEach, describe, expect, it, vi } from "vitest";
import {
  exhibitionListSubtitle,
  calendarDaysBetween,
  chooseCurrentExhibition,
  exhibitionDay,
  exhibitionSubtitle,
  exhibitionToday,
  isInDates,
  shortDate,
  shortDateRange,
  sortForSwitcher,
  timezoneLabel,
  type Exhibition,
} from "./exhibition-context";

function show(id: string, start: string | null, end: string | null, timezone = "Europe/Paris") {
  return {
    id,
    name: id,
    timezone,
    start_date: start,
    end_date: end,
    default_owner_name: null,
  } satisfies Exhibition;
}

// 2026-03-12 10:00 UTC：巴黎 11:00（3 月 12 日），上海 18:00（3 月 12 日），洛杉矶 03:00（3 月 12 日）。
const NOW = new Date("2026-03-12T10:00:00Z");

describe("exhibitionToday / isInDates", () => {
  it("按展会时区取日期：UTC 23:30 在上海已是第二天", () => {
    const late = new Date("2026-03-12T23:30:00Z");
    expect(exhibitionToday("Asia/Shanghai", late)).toBe("2026-03-13");
    expect(exhibitionToday("Europe/Paris", late)).toBe("2026-03-13");
    expect(exhibitionToday("America/Los_Angeles", late)).toBe("2026-03-12");
  });

  it("时区名无效时不抛错，退回本地日期", () => {
    expect(exhibitionToday("Not/AZone", NOW)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("开始和结束当天都算在展期内；没有结束日期只算开始当天；没有开始日期不算", () => {
    expect(isInDates(show("a", "2026-03-12", "2026-03-15"), NOW)).toBe(true);
    expect(isInDates(show("a", "2026-03-10", "2026-03-12"), NOW)).toBe(true);
    expect(isInDates(show("a", "2026-03-13", "2026-03-15"), NOW)).toBe(false);
    expect(isInDates(show("a", "2026-03-12", null), NOW)).toBe(true);
    expect(isInDates(show("a", "2026-03-11", null), NOW)).toBe(false);
    expect(isInDates(show("a", null, "2026-03-15"), NOW)).toBe(false);
  });
});

describe("chooseCurrentExhibition（PO 选项 C）", () => {
  // NOW = 2026-03-12 10:00 UTC（巴黎 11:00，同一天）。
  const past = show("past", "2026-01-05", "2026-01-08");
  const future = show("future", "2026-05-01", null);
  const running = show("running", "2026-03-10", "2026-03-14");
  const runningToo = show("running-too", "2026-03-11", "2026-03-13");

  it("1. 最近打开的展会在展期内：保持不变，即使另有展会也在展期内（尊重手动选择）", () => {
    expect(chooseCurrentExhibition([running, runningToo], "running-too", NOW)).toEqual({
      id: "running-too",
      changed: false,
    });
  });

  it("2. 最近打开的不在展期内、恰好一个在展期内：选它并写回（即使从没打开过）", () => {
    expect(chooseCurrentExhibition([past, running], "past", NOW)).toEqual({
      id: "running",
      changed: true,
    });
    expect(chooseCurrentExhibition([past, running], null, NOW)).toEqual({
      id: "running",
      changed: true,
    });
  });

  it("3. 多个在展期内、最近打开的不在其中：不猜，返回 null（显示“选择展会”）", () => {
    expect(chooseCurrentExhibition([running, runningToo, past], "past", NOW)).toEqual({
      id: null,
      changed: false,
    });
    expect(chooseCurrentExhibition([running, runningToo], null, NOW)).toEqual({
      id: null,
      changed: false,
    });
  });

  it("4. 没有展会在展期内：保持最近打开的；从没打开过返回 null；一个都没有返回 null", () => {
    expect(chooseCurrentExhibition([past, future], "future", NOW)).toEqual({
      id: "future",
      changed: false,
    });
    expect(chooseCurrentExhibition([past, future], null, NOW)).toEqual({
      id: null,
      changed: false,
    });
    expect(chooseCurrentExhibition([], null, NOW)).toEqual({ id: null, changed: false });
  });

  it("不再自动选“最新创建”的展会（列表第一个）", () => {
    expect(chooseCurrentExhibition([future, past], null, NOW).id).toBeNull();
  });

  it("边界日：开始当天、结束当天算展期内；结束后一天、开始前一天不算（按展会时区的日历日期）", () => {
    const startsToday = show("starts", "2026-03-12", "2026-03-15");
    const endsToday = show("ends", "2026-03-09", "2026-03-12");
    const endedYesterday = show("ended", "2026-03-09", "2026-03-11");
    const startsTomorrow = show("tomorrow", "2026-03-13", "2026-03-15");
    expect(chooseCurrentExhibition([startsToday, endedYesterday], null, NOW).id).toBe("starts");
    expect(chooseCurrentExhibition([endsToday, startsTomorrow], null, NOW).id).toBe("ends");
    expect(chooseCurrentExhibition([endedYesterday, startsTomorrow], "ended", NOW).id).toBe(
      "ended",
    );
    // UTC 3 月 12 日 23:30：上海已是 13 日（明天开始的展会已开始），纽约仍是 12 日。
    const late = new Date("2026-03-12T23:30:00Z");
    const shanghai = show("sh", "2026-03-13", "2026-03-15", "Asia/Shanghai");
    const newYork = show("ny", "2026-03-13", "2026-03-15", "America/New_York");
    expect(chooseCurrentExhibition([shanghai, newYork], null, late).id).toBe("sh");
  });
});

describe("顶部条副标题（states.md §0）", () => {
  it("展期内显示第几天", () => {
    expect(exhibitionDay(show("a", "2026-03-10", "2026-03-14"), NOW)).toBe(3);
    expect(exhibitionDay(show("a", "2026-03-13", "2026-03-14"), NOW)).toBeNull();
    expect(exhibitionSubtitle(show("a", "2026-03-12", "2026-03-14"), NOW)).toMatch(/^第 1 天 · /);
  });

  it("开始之前“M月D日开始”；结束之后“已结束 · 开始日期”；没有日期“日期待定”", () => {
    expect(exhibitionSubtitle(show("a", "2026-05-01", "2026-05-03"), NOW)).toMatch(
      /^5月1日开始 · /,
    );
    expect(exhibitionSubtitle(show("a", "2026-03-13", null), NOW)).toMatch(/^3月13日开始 · /);
    // 顶部条和切换面板：已结束只写开始日期（EA-20 第 4 条）。
    expect(exhibitionSubtitle(show("a", "2026-01-05", "2026-01-08"), NOW)).toBe("已结束 · 1月5日");
    expect(exhibitionSubtitle(show("a", "2026-03-11", null), NOW)).toBe("已结束 · 3月11日");
    expect(exhibitionSubtitle(show("a", null, null), NOW)).toMatch(/^日期待定 · /);
  });

  it("往年已结束的展会带年份，跨年的展会按开始日期的年份（EA-20 第 4 条）", () => {
    expect(exhibitionSubtitle(show("a", "2025-09-12", "2025-09-15"), NOW)).toBe(
      "已结束 · 2025年9月12日",
    );
    expect(exhibitionSubtitle(show("a", "2025-12-30", "2026-01-02"), NOW)).toBe(
      "已结束 · 2025年12月30日",
    );
  });

  it("“我的展会”列表里已结束的展会写完整的日期范围", () => {
    expect(exhibitionListSubtitle(show("a", "2026-01-05", "2026-01-08"), NOW)).toBe(
      "已结束 · 1月5日–8日",
    );
    expect(exhibitionListSubtitle(show("a", "2025-12-30", "2026-01-02"), NOW)).toBe(
      "已结束 · 2025年12月30日–2026年1月2日",
    );
    expect(exhibitionListSubtitle(show("a", "2026-05-01", null), NOW)).toMatch(/^5月1日开始 · /);
  });

  it("短日期范围：同月、跨月、跨年、同一天", () => {
    expect(shortDateRange("2026-09-12", "2026-09-15")).toBe("9月12日–15日");
    expect(shortDateRange("2026-09-30", "2026-10-02")).toBe("9月30日–10月2日");
    expect(shortDateRange("2026-12-30", "2027-01-02")).toBe("2026年12月30日–2027年1月2日");
    expect(shortDateRange("2026-09-12", "2026-09-12")).toBe("9月12日");
    expect(shortDateRange("2026-09-12", null)).toBe("9月12日");
    expect(shortDate("2026-01-05")).toBe("1月5日");
  });
});

describe("calendarDaysBetween：日历日期相减，不经过本地时区", () => {
  it("同月、跨月、跨年、跨夏令时切换", () => {
    expect(calendarDaysBetween("2026-09-12", "2026-09-12")).toBe(0);
    expect(calendarDaysBetween("2026-09-12", "2026-09-15")).toBe(3);
    expect(calendarDaysBetween("2026-02-27", "2026-03-02")).toBe(3);
    expect(calendarDaysBetween("2026-12-30", "2027-01-02")).toBe(3);
    expect(calendarDaysBetween("2026-03-28", "2026-03-30")).toBe(2);
  });

  it("美洲时区的展会：当地已是第 2 天时显示第 2 天（UTC 已是第 3 天）", () => {
    const ny = show("ny", "2026-09-12", "2026-09-15", "America/New_York");
    // UTC 9 月 14 日 02:00 = 纽约 9 月 13 日 22:00。
    expect(exhibitionDay(ny, new Date("2026-09-14T02:00:00Z"))).toBe(2);
  });
});

describe("timezoneLabel 的回退", () => {
  const RealFormat = Intl.DateTimeFormat;
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("时区名无效时返回原值", () => {
    expect(timezoneLabel("Not/AZone", NOW)).toBe("Not/AZone");
  });

  it("有效时区返回非空文字（具体文字取决于 ICU 数据，不断言）", () => {
    expect(timezoneLabel("Europe/Berlin", NOW)).not.toBe("");
  });

  it("引擎不支持 longGeneric 时退到 long", () => {
    // 构造函数的替身必须用 function（会被 new 调用），箭头函数不行。
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (
      locale?: string | string[],
      options?: Intl.DateTimeFormatOptions,
    ) {
      if (options?.timeZoneName === "longGeneric") throw new RangeError("unsupported");
      return new RealFormat(locale, options);
    } as unknown as typeof Intl.DateTimeFormat);
    const expected = new RealFormat("zh-CN", { timeZone: "Europe/Berlin", timeZoneName: "long" })
      .formatToParts(NOW)
      .find((part) => part.type === "timeZoneName")?.value;
    expect(timezoneLabel("Europe/Berlin", NOW)).toBe(expected);
  });

  it("两种写法都不支持时返回 IANA 名", () => {
    vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function () {
      throw new RangeError("unsupported");
    } as unknown as typeof Intl.DateTimeFormat);
    expect(timezoneLabel("Europe/Berlin", NOW)).toBe("Europe/Berlin");
  });
});

describe("sortForSwitcher：展期内 → 未开始 → 已结束和日期待定", () => {
  it("展期内按开始日期升序，未开始按最近开始，已结束按最近结束，日期待定最后", () => {
    const list = [
      show("tbd", null, null),
      show("ended-long-ago", "2025-11-01", "2025-11-03"),
      show("upcoming-far", "2026-09-12", "2026-09-15"),
      show("running-later", "2026-03-11", "2026-03-14"),
      show("ended-recent", "2026-03-01", "2026-03-05"),
      show("upcoming-soon", "2026-04-01", null),
      show("running-earlier", "2026-03-10", "2026-03-12"),
    ];
    expect(sortForSwitcher(list, NOW).map((item) => item.id)).toEqual([
      "running-earlier",
      "running-later",
      "upcoming-soon",
      "upcoming-far",
      "ended-recent",
      "ended-long-ago",
      "tbd",
    ]);
  });
});

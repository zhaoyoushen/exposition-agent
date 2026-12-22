import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calendarDaysBetween,
  chooseCurrentExhibition,
  exhibitionDay,
  exhibitionSubtitle,
  exhibitionToday,
  isInDates,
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

describe("chooseCurrentExhibition", () => {
  const past = show("past", "2026-01-05", "2026-01-08");
  const running = show("running", "2026-03-10", "2026-03-14");
  const runningLater = show("running-later", "2026-03-11", "2026-03-13");

  it("展期内自动选中正在进行的展会，并要求写回服务器", () => {
    expect(chooseCurrentExhibition([past, running], "past", NOW)).toEqual({
      id: "running",
      changed: true,
    });
  });

  it("上次打开的展会今天也在进行时保留它（日期重叠用最近打开的）", () => {
    expect(chooseCurrentExhibition([running, runningLater], "running", NOW)).toEqual({
      id: "running",
      changed: false,
    });
  });

  it("多个展会同时进行且上次打开的不在其中：取开始日期最晚的", () => {
    expect(chooseCurrentExhibition([running, runningLater, past], "past", NOW).id).toBe(
      "running-later",
    );
  });

  it("没有进行中的展会时保留上次打开的，不改服务器", () => {
    expect(
      chooseCurrentExhibition([past, show("future", "2026-05-01", null)], "past", NOW),
    ).toEqual({ id: "past", changed: false });
  });

  it("上次打开的展会不在已读取的列表里（超过第一页）时也保留", () => {
    expect(chooseCurrentExhibition([past], "older-page", NOW)).toEqual({
      id: "older-page",
      changed: false,
    });
  });

  it("从没打开过展会时取列表第一个；列表为空返回 null", () => {
    expect(chooseCurrentExhibition([past, running], null, NOW).id).toBe("running");
    expect(chooseCurrentExhibition([past], null, NOW)).toEqual({ id: "past", changed: true });
    expect(chooseCurrentExhibition([], null, NOW)).toEqual({ id: null, changed: false });
  });
});

describe("顶部条文案", () => {
  it("展期内显示第几天", () => {
    expect(exhibitionDay(show("a", "2026-03-10", "2026-03-14"), NOW)).toBe(3);
    expect(exhibitionDay(show("a", "2026-03-13", "2026-03-14"), NOW)).toBeNull();
    expect(exhibitionSubtitle(show("a", "2026-03-12", "2026-03-14"), NOW)).toMatch(/^第 1 天 · /);
  });

  it("展期外显示日期范围，没有日期显示“日期待定”", () => {
    expect(exhibitionSubtitle(show("a", "2026-05-01", "2026-05-03"), NOW)).toMatch(
      /^2026-05-01 – 2026-05-03 · /,
    );
    expect(exhibitionSubtitle(show("a", "2026-05-01", null), NOW)).toMatch(/^2026-05-01 · /);
    expect(exhibitionSubtitle(show("a", null, null), NOW)).toMatch(/^日期待定 · /);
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

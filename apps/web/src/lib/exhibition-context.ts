/**
 * “当前展会”的选择规则和顶部条文案（EA-16）。纯函数，不访问网络，方便单元测试。
 *
 * 当前展会是全局状态，不放在 URL 里；服务器在 member_preferences.last_exhibition_id
 * 保存“上次打开的展会”（ADR 0014 §3），外壳加载时按本文件的规则决定是否改写它。
 */

export type Exhibition = {
  id: string;
  name: string;
  timezone: string;
  start_date: string | null;
  end_date: string | null;
  default_owner_name: string | null;
  can_edit?: boolean;
};

/**
 * 展会所在时区的“今天”，格式 YYYY-MM-DD，和后端 start_date/end_date 的格式一致，可以直接按字符串比较。
 *
 * 为什么按展会时区而不是手机时区：用户人在巴黎看巴黎的展会，手机时区通常一致；
 * 但出差前在国内打开时，判断“展会是否在进行”应以展会当地日期为准。
 * 时区名无效（旧数据或手填错误）时退回手机本地日期，不让整个外壳报错。
 */
export function exhibitionToday(timezone: string, now: Date): string {
  try {
    // en-CA 的日期格式正好是 YYYY-MM-DD。
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  } catch {
    return new Intl.DateTimeFormat("en-CA", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
  }
}

/**
 * 展会今天是否在进行。没有开始日期的展会不算（无法判断）；没有结束日期时只算开始当天。
 */
export function isInDates(exhibition: Exhibition, now: Date): boolean {
  if (!exhibition.start_date) return false;
  const today = exhibitionToday(exhibition.timezone, now);
  const end = exhibition.end_date ?? exhibition.start_date;
  return exhibition.start_date <= today && today <= end;
}

/**
 * 外壳加载时选出当前展会（backlog EA-16，PO 2026-12-22 答复 EA-QA-10，选项 C）：
 *
 * 1. 服务器记的“最近打开”的展会今天在展期内 → 保持不变（尊重用户的手动选择）。
 * 2. 否则，恰好一个展会在展期内 → 选中它（即使从没打开过），并写回服务器。
 * 3. 否则，有多个展会在展期内 → 不猜：返回 null，顶部条显示“选择展会”，用户选的那个成为新的“最近打开”。
 *    服务器只记录最近打开的一个，没有打开历史可以比较，所以不按开始日期或创建时间猜。
 * 4. 否则（没有展会在展期内）→ 保持“最近打开”的那个（顶部条显示“M月D日开始”或“已结束”）；
 *    从没打开过任何展会 → null（“选择展会”）；一个展会都没有 → null（“新建展会”）。
 * 不再自动选“最新创建”的展会。展期外照常可以记录，不拦截。
 *
 * `exhibitions` 必须包含“最近打开”的那个（不在第一页时由外壳单独读取后加进来），否则第 1 条无法判断。
 * 只在外壳加载时调用一次：用户手动切换后，本次使用期间不会被改回。
 * 返回 changed=true 表示需要把结果写回服务器（member_preferences）。
 */
export function chooseCurrentExhibition(
  exhibitions: readonly Exhibition[],
  lastExhibitionId: string | null,
  now: Date,
): { id: string | null; changed: boolean } {
  const last = exhibitions.find((item) => item.id === lastExhibitionId) ?? null;
  if (last && isInDates(last, now)) return { id: last.id, changed: false };
  const running = exhibitions.filter((item) => isInDates(item, now));
  if (running.length === 1)
    return { id: running[0].id, changed: running[0].id !== lastExhibitionId };
  if (running.length > 1) return { id: null, changed: false };
  return { id: last?.id ?? null, changed: false };
}

/** 展会第几天（从 1 开始）；不在展期内返回 null。 */
export function exhibitionDay(exhibition: Exhibition, now: Date): number | null {
  if (!isInDates(exhibition, now) || !exhibition.start_date) return null;
  const today = exhibitionToday(exhibition.timezone, now);
  return calendarDaysBetween(exhibition.start_date, today) + 1;
}

/**
 * 两个日历日期（YYYY-MM-DD）相差几天，b 减 a。
 *
 * 展会日期是日历日期，不是某个时刻：不能 `new Date("2026-09-12")` 再按本地时间算或显示
 * （美洲时区会显示成前一天）。这里拆出年月日数字，用 Date.UTC 换成同一基准上的整天数再相减，
 * 不受本机时区和夏令时影响。
 */
export function calendarDaysBetween(a: string, b: string): number {
  const days = (value: string) => {
    const [year, month, day] = value.split("-").map(Number);
    return Date.UTC(year, month - 1, day) / 86_400_000;
  };
  return days(b) - days(a);
}

/**
 * 时区的中文通称，例如 Europe/Berlin → “中欧时间”（具体文字来自浏览器的 ICU 数据，各引擎可能不同）。
 *
 * 依次尝试：longGeneric（不区分冬夏令时，顶部条只需要让用户认出“哪里的时间”）→ long
 * （不支持 longGeneric 的旧引擎会抛 RangeError）→ 原样返回 IANA 名（时区名无效也会抛错）。
 * 只在浏览器里渲染（外壳在登录恢复后才渲染）：Node 和浏览器的 ICU 数据不同，服务端渲染会导致 hydration 不一致。
 */
export function timezoneLabel(timezone: string, now: Date): string {
  for (const timeZoneName of ["longGeneric", "long"] as const) {
    try {
      const part = new Intl.DateTimeFormat("zh-CN", { timeZone: timezone, timeZoneName })
        .formatToParts(now)
        .find((item) => item.type === "timeZoneName");
      if (part?.value) return part.value;
    } catch {
      // 换下一种写法。
    }
  }
  return timezone;
}

/** 日历日期（YYYY-MM-DD）拆成数字；不经过 Date，避免按本地时区显示成前一天。 */
function ymd(value: string): [number, number, number] {
  const [year, month, day] = value.split("-").map(Number);
  return [year, month, day];
}

/** 短格式日期：“9月12日”。 */
export function shortDate(value: string): string {
  const [, month, day] = ymd(value);
  return `${month}月${day}日`;
}

/**
 * 短格式日期范围（states.md 通用规则，架构师要点 2）：同月“9月12日–15日”、跨月“9月30日–10月2日”、
 * 跨年“2026年12月30日–2027年1月2日”、同一天或没有结束日期“9月12日”。
 * 不用 Intl 的 formatRange：它输出“9月12日至15日”，和设计稿不一致。
 */
export function shortDateRange(start: string, end: string | null): string {
  if (!end || end === start) return shortDate(start);
  const [y1, m1, d1] = ymd(start);
  const [y2, m2, d2] = ymd(end);
  if (y1 !== y2) return `${y1}年${m1}月${d1}日–${y2}年${m2}月${d2}日`;
  if (m1 !== m2) return `${m1}月${d1}日–${m2}月${d2}日`;
  return `${m1}月${d1}日–${d2}日`;
}

/**
 * 顶部条和切换面板的副标题（states.md §0）：
 * 展期内“第 N 天 · 时区通称”；开始之前“M月D日开始 · 时区通称”；没填开始日期“日期待定 · 时区通称”；
 * 结束之后“已结束 · 开始日期”——只写开始日期，开始日期不在今年（按展会时区）时带年份，例如
 * “已结束 · 2025年12月30日”（EA-20：完整的跨年日期范围在 360 宽的顶部条里放不下，往年的展会又必须
 * 看得出是哪一年）。完整的日期范围只在“我的展会”列表里显示（exhibitionListSubtitle）。
 */
export function exhibitionSubtitle(exhibition: Exhibition, now: Date): string {
  const zone = timezoneLabel(exhibition.timezone, now);
  const day = exhibitionDay(exhibition, now);
  if (day !== null) return `第 ${day} 天 · ${zone}`;
  if (!exhibition.start_date) return `日期待定 · ${zone}`;
  const today = exhibitionToday(exhibition.timezone, now);
  if (today < exhibition.start_date) return `${shortDate(exhibition.start_date)}开始 · ${zone}`;
  const [year, month, dayOfMonth] = ymd(exhibition.start_date);
  const sameYear = String(year) === today.slice(0, 4);
  return `已结束 · ${sameYear ? "" : `${year}年`}${month}月${dayOfMonth}日`;
}

/**
 * 顶部条第二行的另一种写法（Designer 2027-01-01）：用手机上的副本打开，今天有几个展会在展期内、不能替用户选，
 * 当前展会（最后选的）又不在展期内。这时换不了展会，写明先记到这里；联网以后再请用户选。
 * `exhibitions` 是副本里的清单。其他情况返回 null，照常用 `exhibitionSubtitle`。
 */
export function recordingHereSubtitle(
  current: Exhibition,
  exhibitions: readonly Exhibition[],
  now: Date,
): string | null {
  if (isInDates(current, now)) return null;
  if (exhibitions.filter((item) => isInDates(item, now)).length < 2) return null;
  const state = !current.start_date
    ? "没填日期"
    : exhibitionToday(current.timezone, now) < current.start_date
      ? "还没开始"
      : "已结束";
  return `${state} · 先记到这里`;
}

/**
 * “我的展会”列表的副标题：和顶部条相同，只是已结束的展会写完整的短格式日期范围
 * （states.md 通用规则“展会日期（短格式）”：完整范围只在“我的展会”列表和展会设置里显示）。
 */
export function exhibitionListSubtitle(exhibition: Exhibition, now: Date): string {
  const subtitle = exhibitionSubtitle(exhibition, now);
  if (!subtitle.startsWith("已结束") || !exhibition.start_date) return subtitle;
  return `已结束 · ${shortDateRange(exhibition.start_date, exhibition.end_date)}`;
}

/**
 * 切换展会面板的顺序（Designer F1 建议）：展期内的在前（开始日期早的在前），然后是还没开始的
 * （最近开始的在前），最后是已结束的（最近结束的在前）和没填日期的。都按展会时区的日历日期判断。
 */
export function sortForSwitcher(exhibitions: readonly Exhibition[], now: Date): Exhibition[] {
  const rank = (item: Exhibition): [number, string] => {
    if (!item.start_date) return [3, ""];
    if (isInDates(item, now)) return [0, item.start_date];
    const today = exhibitionToday(item.timezone, now);
    if (today < item.start_date) return [1, item.start_date];
    // 已结束：结束日期越近越靠前，用取反的排序键实现降序。
    return [2, invert(item.end_date ?? item.start_date)];
  };
  return [...exhibitions]
    .map((item, index) => ({ item, index, key: rank(item) }))
    .sort((a, b) => a.key[0] - b.key[0] || a.key[1].localeCompare(b.key[1]) || a.index - b.index)
    .map(({ item }) => item);
}

/** 把 YYYY-MM-DD 变成按字符串升序排列时日期降序的键。 */
function invert(date: string): string {
  return date.replace(/\d/g, (digit) => String(9 - Number(digit)));
}

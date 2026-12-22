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
 * 外壳加载时选出当前展会（backlog EA-16）：
 *
 * 1. 上次打开的展会今天在进行 → 保留它。这也覆盖了“日期重叠时用最近打开的那个”。
 * 2. 否则，今天有正在进行的展会 → 自动选中它；有多个时取开始日期最晚的
 *    （服务器只记录“最近打开的一个”，没有更多打开历史可比较）。
 * 3. 否则保留上次打开的展会（它仍在列表里时）。
 * 4. 都没有时取列表第一个（服务器按创建时间倒序返回），列表为空返回 null。
 *
 * 只在外壳加载时调用一次，不在每次页面切换时调用：用户手动切到别的展会后，
 * 本次使用期间不会被自动改回去（“用户可以随时手动切换”）；下次打开应用时再按日期选择。
 *
 * 返回 changed=true 表示需要把结果写回服务器（member_preferences）。
 */
export function chooseCurrentExhibition(
  exhibitions: readonly Exhibition[],
  lastExhibitionId: string | null,
  now: Date,
): { id: string | null; changed: boolean } {
  const last = exhibitions.find((item) => item.id === lastExhibitionId) ?? null;
  if (last && isInDates(last, now)) return { id: last.id, changed: false };
  const running = exhibitions
    .filter((item) => isInDates(item, now))
    .sort((a, b) => (b.start_date ?? "").localeCompare(a.start_date ?? ""));
  if (running[0]) return { id: running[0].id, changed: running[0].id !== lastExhibitionId };
  // 上次的展会不在已加载的列表里（例如超过第一页）时也保留，由外壳单独读取。
  if (lastExhibitionId) return { id: lastExhibitionId, changed: false };
  const first = exhibitions[0] ?? null;
  return { id: first?.id ?? null, changed: first !== null };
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

/** 顶部条第二行：“第 2 天 · 中欧时间”；不在展期内显示日期或“日期待定”。 */
export function exhibitionSubtitle(exhibition: Exhibition, now: Date): string {
  const zone = timezoneLabel(exhibition.timezone, now);
  const day = exhibitionDay(exhibition, now);
  if (day !== null) return `第 ${day} 天 · ${zone}`;
  if (!exhibition.start_date) return `日期待定 · ${zone}`;
  const range =
    exhibition.end_date && exhibition.end_date !== exhibition.start_date
      ? `${exhibition.start_date} – ${exhibition.end_date}`
      : exhibition.start_date;
  return `${range} · ${zone}`;
}

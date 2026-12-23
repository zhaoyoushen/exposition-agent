/**
 * 字数上限的计数和出错说明（tokens.md §6“表单校验 · 字数超限”，states.md §0、§9 第 7 条）。
 *
 * 为什么用 `[...text].length` 而不是 `text.length`：JavaScript 字符串的 length 是 UTF-16 码元个数，
 * 表情符号等补充平面字符算 2 个；服务器（Python `len`、pydantic `max_length`）按 Unicode 码位计，
 * 算 1 个。展开成数组按码位拆分，两边口径一致。.NET 类比：`string.Length` 同样是 UTF-16 码元，
 * 要按码位计得用 `StringInfo` 或 `EnumerateRunes()`。
 *
 * 首尾空白：团队设置、核对资料由服务器先去掉首尾空白再检查长度（pydantic `str_strip_whitespace`），
 * 所以这里默认先 `trim()`；打字记录不去首尾空白，调用方传 `trim: false`。
 */

/** 按 Unicode 码位计字数；`trim` 为 true 时先去掉首尾空白。 */
export function countChars(text: string, trim = true): number {
  return [...(trim ? text.trim() : text)].length;
}

/** 超出上限的个数；没超出返回 0。 */
export function excessChars(text: string, max: number, trim = true): number {
  return Math.max(0, countChars(text, trim) - max);
}

/**
 * 超限说明（states.md §0 的句式）：“最多 200 个字符，现在多了 12 个。”；
 * unit 为“字”时：“最多 5000 个字，现在多了 326 个。”。没超出时返回空串。
 */
export function limitMessage(text: string, max: number, unit: "字" | "字符" = "字"): string {
  const excess = excessChars(text, max);
  return excess ? `最多 ${max} 个${unit}，现在多了 ${excess} 个。` : "";
}

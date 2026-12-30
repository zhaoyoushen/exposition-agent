/**
 * 名片和口述不一致时怎么判断“选中了哪一个”、改选时字段变成什么（EA-09；states.md §3.2）。
 *
 * 不另存“用户选了哪一边”：选中状态每次从表单现在的内容算出来，所以用户直接改字段、撤销、换设备打开，
 * 看到的都和字段一致。.NET 类比：相当于 ViewModel 上的只读计算属性，不是一个要同步的状态。
 */
import { leadFields, type LeadFields } from "./lead-fields";

export type ConflictSource = "card" | "spoken";

/** 草稿的 `source_conflicts` 里的一项；默认选哪一边由服务器定。 */
export type CardConflict = {
  field: string;
  /** 值写在哪个字段里：邮箱、电话在联系方式里，职位、地址、网站在备注里。 */
  target: keyof LeadFields;
  card: string;
  spoken: string;
  default: ConflictSource;
};

const EXTRA_LABEL: Record<string, string> = {
  email: "邮箱",
  phone: "电话",
  job_title: "职位",
  address: "地址",
  website: "网站",
};

export function conflictLabel(field: string): string {
  return EXTRA_LABEL[field] ?? leadFields.find(([name]) => name === field)?.[1] ?? field;
}

/** 值是字段里的一段文字（邮箱、电话、职位……），不是整个字段。 */
const partial = (conflict: CardConflict) => conflict.field !== conflict.target;

/**
 * 字段里有没有这个值。一个值包含另一个时（“采购”和“采购经理”），先把长的去掉再找短的，
 * 否则只写着长的那个也会被当成两个都在。
 */
function contains(text: string, value: string, other: string): boolean {
  const rest =
    other.length > value.length && other.includes(value) ? text.replaceAll(other, "\n") : text;
  return rest.includes(value);
}

/**
 * 不是名片的那一边和已确认的资料相同（states.md §3.2“已经确认过的客户补拍名片”）。服务器把口述和客户已有的
 * 资料都放在 `spoken` 里，这里拿值比出来：只知道值相同，不知道当初是说的、打的还是手工改的。
 * 整项字段比全文；字段里的一段文字看有没有，几个邮箱或电话用“ / ”连着时有一个相同就算。
 */
export function isConfirmedValue(conflict: CardConflict, confirmed: LeadFields | null): boolean {
  const text = confirmed?.[conflict.target];
  if (!text) return false;
  const { card, spoken } = conflict;
  if (!partial(conflict)) return text.trim() === spoken.trim();
  const values = conflict.target === "contact_details" ? spoken.split(" / ") : [spoken];
  return values.some((value) => contains(text, value, card));
}

/** 现在选中的是哪一边；null = 用户填了别的内容（两个都不在，或两个都在）。 */
export function selectedSource(
  conflict: CardConflict,
  value: string | null | undefined,
): ConflictSource | null {
  const text = value ?? "";
  const { card, spoken } = conflict;
  const has = partial(conflict)
    ? { card: contains(text, card, spoken), spoken: contains(text, spoken, card) }
    : { card: text.trim() === card.trim(), spoken: text.trim() === spoken.trim() };
  if (has.card === has.spoken) return null;
  return has.card ? "card" : "spoken";
}

/** 点了某一行之后字段的新内容。只动这一处的值，字段里其他文字不变。 */
export function chooseSource(
  conflict: CardConflict,
  value: string | null | undefined,
  source: ConflictSource,
): string {
  const chosen = conflict[source];
  if (!partial(conflict)) return chosen;
  const text = value ?? "";
  if (selectedSource(conflict, text) === source) return text;
  const other = conflict[source === "card" ? "spoken" : "card"];
  // 用函数替换：值里的 “$&” 之类不能被当成替换记号。
  if (contains(text, other, chosen)) {
    if (!chosen.includes(other)) return text.replaceAll(other, () => chosen);
    // 要换成的值里包含旧值：已经写着新值的地方不能再换一次。
    return text
      .split(chosen)
      .map((part) => part.replaceAll(other, () => chosen))
      .join(chosen);
  }
  return text.trim() ? `${text.trimEnd()}\n${chosen}` : chosen;
}

type SourceKind = "voice" | "text" | "card";

export const SOURCE_KIND_LABEL: Record<SourceKind, string> = {
  voice: "录音",
  text: "打字",
  card: "名片",
};

/** “看原文：录音 1 段 · 名片 1 张”；有记录没带采集方式时（旧服务器）只写条数。 */
export function sourcesLabel(kinds: (SourceKind | undefined)[]): string {
  if (kinds.some((kind) => !kind)) return `${kinds.length} 条记录`;
  const units: Record<SourceKind, string> = { voice: "段", text: "条", card: "张" };
  return (["voice", "text", "card"] as const)
    .map((kind) => ({ kind, count: kinds.filter((item) => item === kind).length }))
    .filter(({ count }) => count > 0)
    .map(({ kind, count }) => `${SOURCE_KIND_LABEL[kind]} ${count} ${units[kind]}`)
    .join(" · ");
}

const OMITTED_LABEL: Record<string, string> = { ...EXTRA_LABEL, target_markets: "目标市场" };

/** 备注（或联系方式）放不下时列出没写进去的几项；没有时返回 null（25-18）。 */
export function omittedText(omitted: string[]): string | null {
  if (!omitted.length) return null;
  const names = omitted.map((name) => OMITTED_LABEL[name] ?? conflictLabel(name)).join("、");
  return `备注放不下了：名片上的${names}没写进去，在“看原文”里能看到。`;
}

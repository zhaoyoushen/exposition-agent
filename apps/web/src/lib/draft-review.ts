/**
 * 核对确认页的数据规则（EA-18 + EA-12）：字段分组、字数上限、“你改过”、冲突文案、两步确认。
 *
 * 这里只有纯函数和不碰 DOM 的流程，页面（Designer 样稿到了再做）照着用。规则来源：
 * docs/ux/states.md §3、Designer 2026-12-23 答复（Q2、Q3、Q9、冲突面板）、PO 的取舍
 * （没有“保留我的修改，其余用最新的”，没有变更对照画面）、ADR 0014 增补 B.1/C。
 *
 * 权限一律来自服务器（can_edit、can_confirm、split_prompt.can_decide/can_split），这里不推算。
 */
import { ApiError, apiRequest } from "./api-client";
import { countsChanged } from "./counts-changed";
import type { Draft, Lead, LeadFields } from "./lead-fields";
import { leadFields } from "./lead-fields";
import {
  type QueryFailure,
  type ReceiptQuery,
  type Submission,
  type SubmitOutcome,
  checkReceipt,
  queryReceipts,
  submitWithReceipt,
} from "./submission";

export type FieldName = keyof LeadFields;

/** 每个字段的字数上限（PO 2026-12-23，与服务器 LeadFieldsV1 相同）。 */
export const FIELD_LIMIT = 2000;

/** 三组字段（Designer Q2）。跟进日期原话不是可编辑字段，是“跟进日期”下面的只读小字。 */
export const fieldGroups: { title: string; fields: FieldName[] }[] = [
  {
    title: "客户是谁",
    fields: ["company", "contact_name", "country", "city", "contact_details", "business_type"],
  },
  {
    title: "要什么",
    fields: ["product", "requirements", "quantity", "moq", "target_price", "delivery_requirement"],
  },
  { title: "下一步", fields: ["next_action", "follow_up_date", "owner_name", "notes"] },
];

const labels = new Map<FieldName, string>(leadFields.map(([field, label]) => [field, label]));

export function fieldLabel(field: FieldName): string {
  return labels.get(field) ?? field;
}

/**
 * 字数：按 Unicode 字符（码点）计，先去首尾空白——与服务器一致（Pydantic 先 strip 再比 max_length，
 * Python 的 len 按码点）。不用 `value.length`：UTF-16 会把一个 emoji 算成 2。
 */
export function charCount(value: string | null | undefined): number {
  return [...(value ?? "").trim()].length;
}

/** 超出上限的字段，按页面上的顺序（第一个就是“焦点落到第一个超限字段”的那个）。 */
export function overLimitFields(fields: LeadFields): { field: FieldName; excess: number }[] {
  return fieldGroups
    .flatMap((group) => group.fields)
    .map((field) => ({ field, excess: charCount(fields[field]) - FIELD_LIMIT }))
    .filter((item) => item.excess > 0);
}

/** 超限说明（states.md §3 10-03，Designer）：“备注”本身超限时不写后半句。 */
export function overLimitMessage(field: FieldName, excess: number): string {
  const first = `这一项超出上限 ${excess} 字。请删掉重复内容`;
  return field === "notes" ? `${first}。` : `${first}，或把细节放到“备注”。`;
}

function normalized(value: string | null | undefined): string | null {
  const text = (value ?? "").trim();
  return text === "" ? null : text;
}

/** 空字段：值为空。跟进日期例外：日期空但有原话时不算空（行不收起，让用户自己填日期）。 */
export function isEmptyField(fields: LeadFields, field: FieldName): boolean {
  if (field === "follow_up_date")
    return (
      normalized(fields.follow_up_date) === null && normalized(fields.follow_up_date_raw) === null
    );
  return normalized(fields[field]) === null;
}

/**
 * 分组和“没提到的”：按**载入时**的值分（编辑过程中不挪动，避免页面别处跳动）。
 * 填了值、保存后，下次打开时它们出现在各自的组里。
 */
export function partitionFields(loaded: LeadFields): {
  groups: { title: string; fields: FieldName[] }[];
  empty: FieldName[];
} {
  return {
    groups: fieldGroups
      .map((group) => ({ ...group, fields: group.fields.filter((f) => !isEmptyField(loaded, f)) }))
      .filter((group) => group.fields.length > 0),
    empty: fieldGroups.flatMap((group) => group.fields.filter((f) => isEmptyField(loaded, f))),
  };
}

/** “你改过”：当前值（含没保存的输入）与 AI 原值不同。手工草稿（没有 AI 原值）不标。 */
export function editedByMe(fields: LeadFields, ai: LeadFields | null | undefined): Set<FieldName> {
  const edited = new Set<FieldName>();
  if (!ai) return edited;
  for (const group of fieldGroups)
    for (const field of group.fields)
      if (normalized(fields[field]) !== normalized(ai[field])) edited.add(field);
  return edited;
}

/** 两份资料之间改了哪些字段（冲突面板“改了哪几项”、未保存离开的“改了 N 处”）。 */
export function changedFields(before: LeadFields, after: LeadFields): FieldName[] {
  return fieldGroups
    .flatMap((group) => group.fields)
    .filter((field) =>
      field === "follow_up_date"
        ? normalized(before.follow_up_date) !== normalized(after.follow_up_date) ||
          normalized(before.follow_up_date_raw) !== normalized(after.follow_up_date_raw)
        : normalized(before[field]) !== normalized(after[field]),
    );
}

/** “改了‘数量’和‘跟进日期’”；三项及以上：“改了‘数量’‘跟进日期’等 5 项”。 */
export function changedFieldsText(fields: FieldName[]): string {
  const quoted = fields.map((field) => `“${fieldLabel(field)}”`);
  if (quoted.length === 0) return "改了资料";
  if (quoted.length === 1) return `改了${quoted[0]}`;
  if (quoted.length === 2) return `改了${quoted[0]}和${quoted[1]}`;
  return `改了${quoted[0]}${quoted[1]}等 ${quoted.length} 项`;
}

/** D8（Designer Q9）：草稿包含的记录里有被校正时间的，并且跟进日期有值，才提示。 */
export function showDateCorrectedHint(
  draft: Draft,
  messages: { id: string; captured_at_corrected?: boolean }[],
  fields: LeadFields,
): boolean {
  if (normalized(fields.follow_up_date) === null) return false;
  const included = new Set(draft.included_message_ids ?? []);
  return messages.some((message) => included.has(message.id) && message.captured_at_corrected);
}

export const DATE_CORRECTED_HINT = "记录时间已校正，请核对这个日期。";

// ---- 冲突（409 DRAFT_STATE_CHANGED） ----

export type ConflictReason =
  "DRAFT_EDITED" | "DRAFT_SUPERSEDED" | "LEAD_CONFIRMED" | "RECORD_DELETED";

export type DraftConflict = {
  reason: ConflictReason;
  byName: string | null;
  at: string | null;
  /** 是本人引起的（例如自己补记了一条）：括号里不写名字和时间。 */
  byMe: boolean;
};

const REASONS = new Set<ConflictReason>([
  "DRAFT_EDITED",
  "DRAFT_SUPERSEDED",
  "LEAD_CONFIRMED",
  "RECORD_DELETED",
]);

/** 从服务器的 409 里读出冲突原因和“谁、何时”；不是草稿冲突时返回 null。 */
export function draftConflict(error: unknown): DraftConflict | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  const details = error.details ?? {};
  const reason = details.reason;
  if (typeof reason !== "string" || !REASONS.has(reason as ConflictReason)) return null;
  return {
    reason: reason as ConflictReason,
    byName: typeof details.by_name === "string" ? details.by_name : null,
    at: typeof details.at === "string" ? details.at : null,
    byMe: details.by_me === true,
  };
}

function parts(at: Date, timeZone: string): Record<string, string> {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  return Object.fromEntries(formatted.map((part) => [part.type, part.value]));
}

/** 冲突里的时间按展会时区：当天只写“10:32”，不是当天写“03-12 10:32”（Designer Q3）。 */
export function conflictTime(at: string, timeZone: string, now: Date = new Date()): string {
  const when = parts(new Date(at), timeZone);
  const today = parts(now, timeZone);
  const time = `${when.hour}:${when.minute}`;
  const sameDay = when.year === today.year && when.month === today.month && when.day === today.day;
  return sameDay ? time : `${when.month}-${when.day} ${time}`;
}

/** DRAFT_SUPERSEDED 的括号：“（王小雨，10:32）”；本人引起或没有名字时为空串。 */
export function supersededBracket(
  conflict: DraftConflict | null,
  timeZone: string,
  now?: Date,
): string {
  if (!conflict || conflict.byMe || !conflict.byName || !conflict.at) return "";
  return `（${conflict.byName}，${conflictTime(conflict.at, timeZone, now)}）`;
}

/** DRAFT_EDITED 面板正文（PO 去掉合并按钮之后的写法，协调者 2026-12-23）。 */
export function editedPanelBody(
  conflict: DraftConflict,
  fields: FieldName[],
  timeZone: string,
  now?: Date,
): string {
  const who = conflict.byName ?? "别人";
  const when = conflict.at ? ` 在 ${conflictTime(conflict.at, timeZone, now)}` : "";
  return `${who}${when} ${changedFieldsText(fields)}。你的修改存不进去了，要在最新的资料上重新改。`;
}

/** LEAD_CONFIRMED 面板正文（Designer）。 */
export function confirmedPanelBody(conflict: DraftConflict, timeZone: string, now?: Date): string {
  const who = conflict.byName ?? "别人";
  const when = conflict.at ? ` 在 ${conflictTime(conflict.at, timeZone, now)}` : "";
  return `${who}${when} 确认了这位客户。你的修改已经不能存进这份草稿。要改已确认的资料，回到客户详情点“修改”。`;
}

// ---- 别人已经处理过这条提示（EA-12 v2 打开前必须修好的第 5 条，Designer 2026-12-24） ----

/** 服务器 409 `SPLIT_PROMPT_DECIDED` 的 details：别人先拆分了，或先选了“只有 1 位客户”。 */
export type PromptDecided = {
  decision: "split" | "not_multiple";
  byName: string | null;
  at: string | null;
  byMe: boolean;
};

/** 用户按的是哪个按钮：决定正文的最后一句（“确认客户资料”到不了这里，见开发记录）。 */
export type DecidedEntry = "split" | "not_multiple";

/** 从拆分或选择的错误里认出“别人已经处理过”；不是这种错误时返回 null。 */
export function promptDecided(error: unknown): PromptDecided | null {
  if (!(error instanceof ApiError) || error.code !== "SPLIT_PROMPT_DECIDED") return null;
  const details = error.details ?? {};
  return {
    decision: details.decision === "not_multiple" ? "not_multiple" : "split",
    byName: typeof details.by_name === "string" ? details.by_name : null,
    at: typeof details.at === "string" ? details.at : null,
    byMe: details.by_me === true,
  };
}

/**
 * 面板的标题和正文（Designer 2026-12-24 的文字和修正）。
 *
 * 已经拆分：第一句按知道什么来选——谁、何时都知道；不知道谁、何时（条数总是知道）。
 * 接着按用户按的按钮：拆成 N 条 → “你不用再拆。”；“不是，只有 1 位客户” → 没有。
 * 已经选了“只有 1 位客户”：另一种标题。两种标题最后都按 `unsaved` 加
 * “这一页上没保存的修改不会保留。”（面板打开时表单有没保存的修改）。
 * 条数用面板打开时页面上提示的 `copy_count`（服务器写入选择时清空了客户人数，给不出）。
 * 时间按展会时区，规则和冲突面板一样。内容在面板打开时定下，之后的后台读取不改它。
 */
export function decidedPanelText(
  decided: PromptDecided,
  entry: DecidedEntry,
  copyCount: number,
  unsaved: boolean,
  timeZone: string,
  now?: Date,
): { title: string; body: string } {
  const known = decided.byName && decided.at;
  const by = known ? `${decided.byName} 在 ${conflictTime(decided.at!, timeZone, now)}` : null;
  const tail = unsaved ? "这一页上没保存的修改不会保留。" : "";
  if (decided.decision === "not_multiple")
    return {
      title: "这条提示已经处理过了",
      body:
        (by
          ? `${by} 选了“只有 1 位客户”，这条记录没有拆分。`
          : "别人已经选了“只有 1 位客户”，这条记录没有拆分。") + tail,
    };
  const first = by
    ? `${by} 把它拆成了 ${copyCount} 条，放进了自己的待处理。`
    : `别人已经把它拆成了 ${copyCount} 条，放进了自己的待处理。`;
  return {
    title: "这条记录已经被拆分了",
    body: first + (entry === "split" ? "你不用再拆。" : "") + tail,
  };
}

/** “看最新的资料”读取失败时按钮上方红条的原因（读取类通用文案）。 */
export const READ_FAILURE: Record<QueryFailure, string> = {
  no_response: "连接不上，请检查网络后再试一次。",
  timeout: "连接超时，请再试一次。",
  server_error: "服务暂时不可用，请稍后再试。",
  unreadable: "服务暂时不可用，请稍后再试。",
};

/** 客户随拆分删除后离开页面的提示（4 秒提示条）。 */
export const DELETED_WITH_SPLIT = "这位客户没有别的记录，已经随拆分一起删除。";

// ---- 两步确认（EA-18 第 5、7 条） ----

export type ReviewApi = {
  save: (
    draftId: string,
    body: { request_id: string; revision: number; fields: LeadFields },
  ) => Promise<Draft>;
  confirm: (
    draftId: string,
    body: { request_id: string; revision: number; base_version: number },
  ) => Promise<Lead>;
  /** 重新读取客户（GET /leads/{id}）：查询确认“已处理”后拿当前状态。 */
  readLead: () => Promise<Lead>;
  query?: ReceiptQuery;
};

/** 存草稿和确认各一个提交编号；编号按“一次操作 + 一个目标”持有（submission.ts）。 */
export type ReviewSubmissions = { save: Submission; confirm: Submission };

export type ReviewStep = "save" | "confirm";

/**
 * 提交的结果。结果本身由提交请求（或按编号查询）决定，不依赖之后的重新读取
 * （Designer 验收必须改 3）：读取失败只在 `readFailed` 里说明，由页面另给一个“再试一次”。
 */
export type ReviewOutcome =
  /** 存成功。`draft` 是存好的那一份；查询确认“已处理”后重新读取失败时没有它（`readFailed`）。 */
  | { kind: "saved"; draft?: Draft; readFailed?: boolean }
  | { kind: "confirmed" }
  /**
   * 下面三种“被拒绝”在两步确认里可能发生在第一步存成功之后：`saved` 是刚存好的那一份。
   * 页面必须先用上它（新的 revision、表单算干净），再处理拒绝本身——否则之后的重新读取会被当成
   * “有新的整理结果”，下一次存草稿或确认拿着旧 revision 被当成“被别人改过”（打开 v2 前必须修好的第 1 条）。
   */
  | { kind: "conflict"; conflict: DraftConflict; saved?: Draft }
  | { kind: "split_undecided"; saved?: Draft }
  | { kind: "rejected"; error: ApiError; saved?: Draft }
  /** 确认没有处理：横幅“没 X 成功，请再试一次”；第一步已经存成功时带上存好的草稿。 */
  | { kind: "not_done"; step: ReviewStep; saved?: Draft; readFailed?: boolean }
  /** 查询也失败：主按钮换成“重新核对/重新确认”，只查询、不重新提交（`recheckReview`）。 */
  | { kind: "unknown"; step: ReviewStep; reason: QueryFailure; saved?: Draft };

function rejected(error: ApiError, saved?: Draft): ReviewOutcome {
  const conflict = draftConflict(error);
  if (conflict) return { kind: "conflict", conflict, saved };
  if (error.code === "SPLIT_UNDECIDED") return { kind: "split_undecided", saved };
  return { kind: "rejected", error, saved };
}

/** 确认没处理、但客户已经是已确认：别人这段时间确认了，走版本冲突面板（EA-18 第 5 条）。 */
function confirmedByOther(lead: Lead, draft: Draft): DraftConflict | null {
  if (lead.confirmed_data === null || lead.version <= draft.base_version) return null;
  return {
    reason: "LEAD_CONFIRMED",
    byName: lead.confirmed_by_name ?? null,
    at: lead.confirmed_at ?? null,
    byMe: false,
  };
}

async function confirmStep(
  draft: Draft,
  api: ReviewApi,
  submissions: ReviewSubmissions,
  saved: Draft | undefined,
  onChecking?: (step: ReviewStep) => void,
): Promise<ReviewOutcome> {
  const query = api.query ?? queryReceipts;
  const outcome = await submitWithReceipt(
    submissions.confirm,
    (id) =>
      api.confirm(draft.id, {
        request_id: id,
        revision: draft.revision,
        base_version: draft.base_version,
      }),
    query,
    () => onChecking?.("confirm"),
  );
  return afterConfirm(outcome, draft, api, saved);
}

async function afterConfirm(
  outcome: SubmitOutcome<Lead>,
  draft: Draft,
  api: ReviewApi,
  saved: Draft | undefined,
): Promise<ReviewOutcome> {
  switch (outcome.status) {
    case "succeeded":
    case "confirmed":
      countsChanged("now"); // 首页数字和“待处理”角标
      // 已经确认：回到待处理，不需要再读取（读取失败也不影响结果）。
      return { kind: "confirmed" };
    case "rejected":
      return rejected(outcome.error, saved);
    case "not_done": {
      // 读一次看是不是别人这段时间确认了；读不到时按“没确认成功”处理，另外说明读取失败。
      let lead: Lead;
      try {
        lead = await api.readLead();
      } catch {
        return { kind: "not_done", step: "confirm", saved, readFailed: true };
      }
      const other = confirmedByOther(lead, draft);
      return other
        ? { kind: "conflict", conflict: other, saved }
        : { kind: "not_done", step: "confirm", saved };
    }
    case "unknown":
      return { kind: "unknown", step: "confirm", reason: outcome.reason, saved };
  }
}

/**
 * 第一步（存草稿）的编号查询确认“已处理”时，重新读取拿到新的 revision。
 * 读取失败：仍然算存成功，但没有新的 revision——页面要先重新读取成功，才能再提交
 * （否则下一次保存会因为手里是旧版本而被当成“被别人改过”）。
 */
async function reloadSaved(api: ReviewApi, draft: Draft): Promise<Draft | ReviewOutcome> {
  let lead: Lead;
  try {
    lead = await api.readLead();
  } catch {
    return { kind: "saved", readFailed: true };
  }
  if (lead.draft && lead.draft.id === draft.id) return lead.draft;
  return { kind: "not_done", step: "save" };
}

/**
 * 点“存草稿”（mode=save）或“确认客户资料”（mode=confirm）。
 *
 * - 存草稿：一个请求。
 * - 确认，表单没改过：只发确认。
 * - 确认，改过：先存草稿（编号 A），成功后用新的 revision 确认（编号 B）。任何一步结果不明确都先按
 *   编号查询。第一步成功、第二步没成功时停在“已存草稿、未确认”，界面不新增状态，用户再点确认即可。
 *
 * 字段超限时调用方不调用这里（两个按钮都不发请求，焦点落到第一个超限字段）。
 */
export async function submitReview(options: {
  mode: ReviewStep;
  draft: Draft;
  fields: LeadFields;
  dirty: boolean;
  api: ReviewApi;
  submissions: ReviewSubmissions;
  /** 结果不明确、开始按编号查询时调用：按钮换成“正在确认…”（states.md §3“存草稿失败”）。 */
  onChecking?: (step: ReviewStep) => void;
}): Promise<ReviewOutcome> {
  const { mode, draft, fields, dirty, api, submissions, onChecking } = options;
  let current = draft;
  let saved: Draft | undefined;
  if (mode === "save" || dirty) {
    const outcome = await submitWithReceipt(
      submissions.save,
      (id) => api.save(draft.id, { request_id: id, revision: draft.revision, fields }),
      api.query ?? queryReceipts,
      () => onChecking?.("save"),
    );
    if (outcome.status === "rejected") return rejected(outcome.error);
    if (outcome.status === "not_done") return { kind: "not_done", step: "save" };
    if (outcome.status === "unknown")
      return { kind: "unknown", step: "save", reason: outcome.reason };
    if (outcome.status === "succeeded") saved = outcome.result;
    else {
      const reloaded = await reloadSaved(api, draft);
      if ("kind" in reloaded) return reloaded;
      saved = reloaded;
    }
    current = saved;
    if (mode === "save") return { kind: "saved", draft: saved };
  }
  return confirmStep(current, api, submissions, saved, onChecking);
}

/**
 * “重新核对 / 重新确认”（10-09）：只按当前编号再查询一次，不重新提交。
 * 查到已处理按成功；查到没处理按“没 X 成功”；仍然查不到保持 unknown。
 */
export async function recheckReview(options: {
  step: ReviewStep;
  draft: Draft;
  api: ReviewApi;
  submissions: ReviewSubmissions;
  saved?: Draft;
}): Promise<ReviewOutcome> {
  const { step, draft, api, submissions, saved } = options;
  const submission = step === "save" ? submissions.save : submissions.confirm;
  const check = await checkReceipt(submission.id(), api.query ?? queryReceipts);
  if (check.status === "unknown") return { kind: "unknown", step, reason: check.reason, saved };
  if (check.status === "done") submission.finish();
  if (step === "save") {
    if (check.status === "not_done") return { kind: "not_done", step: "save" };
    const reloaded = await reloadSaved(api, draft);
    return "kind" in reloaded ? reloaded : { kind: "saved", draft: reloaded };
  }
  return afterConfirm(
    check.status === "done" ? { status: "confirmed" } : { status: "not_done" },
    saved ?? draft,
    api,
    saved,
  );
}

// ---- 未保存离开（D-01，10-07 / 10-10） ----

/** 未保存离开面板要的数字：改了几处、有几项超限（有超限时不提供“存草稿再离开”）。 */
export function unsavedSummary(
  loaded: LeadFields,
  fields: LeadFields,
): { changed: number; overLimit: number } {
  return {
    changed: changedFields(loaded, fields).length,
    overLimit: overLimitFields(fields).length,
  };
}

// ---- 接口 ----

/** 页面用的真实接口（测试里换成替身）。 */
export function reviewApi(leadId: string): ReviewApi {
  return {
    save: (draftId, body) =>
      apiRequest(`/lead-drafts/${draftId}`, {
        method: "PATCH",
        body: JSON.stringify(body),
      }) as Promise<Draft>,
    confirm: (draftId, body) =>
      apiRequest(`/lead-drafts/${draftId}/confirm`, {
        method: "POST",
        body: JSON.stringify(body),
      }) as Promise<Lead>,
    readLead: () => apiRequest(`/leads/${leadId}`) as Promise<Lead>,
  };
}

/** “不是，只有 1 位客户”（EA-12 第 5 条）：天然幂等，不需要提交编号。返回客户当前的待确认草稿。 */
export function decideNotMultiple(promptId: string): Promise<{ draft: Draft | null }> {
  return apiRequest(`/split-prompts/${promptId}/decision`, {
    method: "POST",
    body: JSON.stringify({ decision: "not_multiple" }),
  }) as Promise<{ draft: Draft | null }>;
}

export type SplitResult = {
  /** 放进拆分人待处理的副本；重放（回应丢了以后重发）时为 null。 */
  copies: { id: string }[] | null;
  lead_deleted: boolean | null;
  holder_name?: string;
  replayed?: boolean;
};

/** 拆分（EA-12 第 4 条）：发一次请求，带提交编号（结果不明确时由调用方按编号查询，submission.ts）。 */
/**
 * 拆分。带上页面显示的那份草稿（QA EA-QA-24，ADR 0014 增补 C.9）：服务器在客户锁下用和编辑、
 * 确认同一个规则核对，别人这段时间改过草稿或有了新结果时 409 `DRAFT_STATE_CHANGED`。
 */
export function sendSplit(
  promptId: string,
  requestId: string,
  shown: { id: string; revision: number },
): Promise<SplitResult> {
  return apiRequest(`/split-prompts/${promptId}/split`, {
    method: "POST",
    body: JSON.stringify({ request_id: requestId, draft_id: shown.id, revision: shown.revision }),
  }) as Promise<SplitResult>;
}

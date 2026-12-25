import type { CardConflict } from "./card-conflicts";

/** 与后端 LeadFieldsV1 对应的固定表单；空白提交为 null，不能把未知变成猜测值。 */
export const leadFields = [
  ["company", "公司"],
  ["contact_name", "联系人"],
  ["country", "国家"],
  ["city", "城市"],
  ["contact_details", "联系方式"],
  ["business_type", "业务类型"],
  ["product", "产品"],
  ["requirements", "需求"],
  ["quantity", "数量"],
  ["moq", "起订量"],
  ["target_price", "目标价格"],
  ["delivery_requirement", "交付要求"],
  ["next_action", "下一步"],
  ["owner_name", "负责人"],
  ["follow_up_date", "跟进日期"],
  ["follow_up_date_raw", "跟进日期原话"],
  ["notes", "备注"],
] as const;
export type LeadFields = Record<(typeof leadFields)[number][0], string | null>;
/**
 * 多位客户的提示（EA-12）。权限和后果都由服务器算好，前端只照着显示：
 * - `can_decide`：能选“不是，只有 1 位客户”（草稿的确认人或管理员）；
 * - `can_split`：还能拆分（这一批记录全是自己录的，或是管理员）；
 * - `deletes_customer`：拆走后这位客户没有别的记录、也没确认过，会一起删除；
 * - `other_recorder_names`：这一批里别人的名字（拆开后录入人会显示成拆分人）。
 */
export type SplitPrompt = {
  id: string;
  /** record：这段记录本身；supplement：补充的记录里提到了另一位客户。 */
  kind: "record" | "supplement";
  mentions: { name: string | null; detail: string | null }[];
  customer_count: number;
  record_count: number;
  copy_count: number;
  can_decide: boolean;
  can_split: boolean;
  deletes_customer: boolean;
  other_recorder_names: string[];
  /** 能处理这条提示的人（草稿确认人）的显示名，只读查看者的说明里用。 */
  decider_name: string | null;
};

export type Draft = {
  id: string;
  revision: number;
  base_version: number;
  candidate_data: LeadFields;
  /** 以下字段 EA-18 起由服务器返回；旧响应里没有时按缺省处理。 */
  status?: "pending" | "confirmed" | "superseded";
  /** AI 给出的原值，“你改过”的基准（手工草稿为 null，不标“你改过”）。 */
  ai_candidate_data?: LeadFields | null;
  /** 这份草稿包含的记录（D8：其中有被校正时间的记录时提示核对跟进日期）。 */
  included_message_ids?: string[];
  can_edit?: boolean;
  can_confirm?: boolean;
  confirmer_name?: string | null;
  updated_by_name?: string | null;
  updated_at?: string | null;
  split_prompt?: SplitPrompt | null;
  /** 名片和口述不一致的项（EA-09）；没有时是空数组，旧服务器没有这一项。 */
  source_conflicts?: CardConflict[];
  /** 名片上因为备注放不下而没写进去的项（职位、地址、网站）。 */
  omitted_notes?: string[];
};

/** 一条记录的整理状态（服务器读取时推导，EA-05/06）：已整理 / 整理中 / 整理失败。 */
export type RecordState = "processed" | "processing" | "failed";
/** 删除这条记录后待确认资料会怎样（EA-06b）：不变 / 按剩下的记录重新整理 / 直接作废。 */
export type DeleteEffect = "none" | "rebuild" | "discard";
/** 失败类别：界面只按它选文案，不看错误码（架构师 2026-12-23）。 */
export type FailureKind = "temporary" | "not_configured" | "data_invalid";

/** 客户级的整理汇总（GET /leads/{id}、提交记录和重新整理的响应都带）。 */
export type Processing = {
  state: "idle" | "processing" | "failed";
  /** 还没整理进资料的记录数。 */
  count: number;
  run_id: string | null;
  /** 只给日志和支持人员看，界面不按它分支。 */
  error_code: string | null;
  failure_kind: FailureKind | null;
  has_pending_draft: boolean;
};

export type LeadMessage = {
  id: string;
  client_message_id: string;
  content: string;
  /** 首次提交的文字（EA-07，tb0008）：和 content 不同时显示“看修改前的文字”。 */
  original_content?: string;
  capture_kind?: "voice" | "text" | "card";
  recorded_at: string;
  /** 记录时间：手机首次保存的时间（EA-08 之前等于服务器接收时间）。 */
  captured_at?: string;
  captured_at_corrected?: boolean;
  /** 这条记录录入人的当前显示名。 */
  created_by_name?: string;
  sequence: number;
  can_delete?: boolean;
  processing_state?: RecordState;
  delete_effect?: DeleteEffect;
};

export type LeadDisplay = {
  company: string | null;
  contact_name: string | null;
  country: string | null;
  product: string | null;
};

export type Lead = {
  id: string;
  exhibition_id: string;
  exhibition_name: string;
  conversation_id: string;
  version: number;
  confirmed_data: LeadFields | null;
  /** 确认人当前显示名和确认时间（EA-18：确认结果不明确、查到已被别人确认时写“谁、何时”）。 */
  confirmed_by_name?: string | null;
  confirmed_at?: string | null;
  has_draft?: boolean;
  /** 客户列表里的汇总状态，与详情的 processing.state 同一套词。 */
  processing_state?: Processing["state"];
  /**
   * 客户行的录入人：第一条记录的录入人当前显示名，没有记录时是客户创建人（EA-02b）。只用于显示；
   * 能不能删除、能不能发起修改看服务端给的 can_delete / can_start_manual_draft，不能据此推断。
   */
  recorder_name?: string;
  /** 第一条记录的记录时间（UTC ISO 8601）；没有记录时为 null。按 exhibition_timezone 显示。 */
  first_captured_at?: string | null;
  /** 第一条记录的时间被服务器校正过（手机时间超出可信范围）。只在应用里提示，Excel 不标。 */
  first_captured_at_corrected?: boolean;
  /** 展会时区（IANA 名），详情接口返回；列表接口在顶层返回。 */
  exhibition_timezone?: string;
  can_delete?: boolean;
  /**
   * 客户列表的卡片字段（EA-19），服务器算好，前端照着显示，不自己推算：
   * - confirmation_state：有待确认草稿 pending（已确认又有新补充的也算）；确认过 confirmed；都没有 none；
   * - display：卡片上的公司、联系人、国家、产品，有待确认草稿取草稿；读不懂的值为 null；
   * - can_confirm：轮到本人确认（管理员任何一份）。
   */
  confirmation_state?: "pending" | "confirmed" | "none";
  display?: LeadDisplay;
  can_confirm?: boolean;
  draft: Draft | null;
  messages: LeadMessage[];
  older_messages_before: number | null;
  processing: Processing;
};

/** 失败横幅的原因句（states.md §4.2 B）。data_invalid 按有没有待确认的资料分两句。 */
export function failureReason(kind: FailureKind | null, hasPendingDraft: boolean): string {
  if (kind === "not_configured") return "AI 服务暂时用不了，请稍后再重新整理。";
  if (kind === "data_invalid")
    return hasPendingDraft
      ? "这位客户的资料里有不合规的内容，现在整理不了。请先检查并保存待确认的资料，再重新整理。"
      : "这位客户已保存的资料有问题，暂时整理不了。请截图告诉团队管理员。";
  return "AI 这次没整理出来，可以过一会儿再试。";
}

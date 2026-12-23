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
export type Draft = {
  id: string;
  revision: number;
  base_version: number;
  candidate_data: LeadFields;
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
  recorded_at: string;
  sequence: number;
  can_delete?: boolean;
  processing_state?: RecordState;
  delete_effect?: DeleteEffect;
};

export type Lead = {
  id: string;
  exhibition_id: string;
  exhibition_name: string;
  conversation_id: string;
  version: number;
  confirmed_data: LeadFields | null;
  has_draft?: boolean;
  /** 客户列表里的汇总状态，与详情的 processing.state 同一套词。 */
  processing_state?: Processing["state"];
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

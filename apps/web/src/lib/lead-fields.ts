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
export type Run = {
  id: string;
  status: "running" | "succeeded" | "failed";
  error_code: string | null;
  started_at: string;
  context_snapshot?: { unsummarized_history_count?: number } | null;
};
export type Lead = {
  id: string;
  exhibition_id: string;
  exhibition_name: string;
  conversation_id: string;
  version: number;
  confirmed_data: LeadFields | null;
  has_draft?: boolean;
  draft: Draft | null;
  messages: {
    id: string;
    client_message_id: string;
    content: string;
    recorded_at: string;
    sequence: number;
  }[];
  older_messages_before: number | null;
  runs: Run[];
};

export function runMessage(run?: Run) {
  if (!run) return "原文已保存，可以开始整理。";
  if (run.status === "running") return "正在整理。可以刷新查看结果；若处理已中断，两分钟后可重试。";
  if (run.status === "succeeded")
    return (run.context_snapshot?.unsummarized_history_count ?? 0) > 0
      ? "整理完成，请核对并确认。部分较早记录尚未纳入本次整理；若涉及旧约定，请对照历史核对。"
      : "整理完成，请核对并确认。";
  if (run.error_code === "MODEL_NOT_CONFIGURED")
    return "AI 服务尚未配置，原文已保存。配置完成后可重试。";
  if (run.error_code === "CONTEXT_CHANGED")
    return "整理期间资料被更新，已保留原有修改。请重新加载并重试这条记录。";
  return "整理暂未成功，原文已保存，可以重试。";
}

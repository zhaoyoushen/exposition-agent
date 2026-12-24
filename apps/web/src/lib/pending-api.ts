/**
 * “我的待处理”和提交核对后的文字（EA-07；ADR 0014 增补 A，架构师 Q14、D3）。
 *
 * - `GET /me/pending?exhibition_id=`：需要重试、核对文字、确认资料、处理中四组和角标 `needs_action`；
 * - `POST /me/pending/review`：改文字 + 选归属 + 开始整理，一个请求、一个编号（`request_id`）、一张回执；
 *   没有明确结果时按编号查回执（`lib/submission.ts`）；
 * - `GET /exhibitions/{id}/notes`：本人持有的展会笔记（之后仍能分配，复用同一个提交接口）；
 * - `GET /exhibitions/{id}/leads?q=`：在这个展会里按公司名和联系人搜索客户。
 */
import { apiRequest } from "./api-client";
import type { Lead, LeadFields } from "./lead-fields";
import { leadTitle } from "./lead-title";

export type PendingRecord = {
  id: string;
  content: string;
  original_content: string;
  capture_kind: "voice" | "text" | "card";
  captured_at: string;
  captured_at_corrected?: boolean;
  created_by: string;
  created_by_name?: string;
  /** 转交来的项录入人不是我（PO D4）：小字行加“李强 录入”。 */
  is_mine: boolean;
  resolution: "needs_selection" | "note" | "customer";
};

export type PendingCustomer = {
  lead_id: string;
  company: string | null;
  contact_name: string | null;
  count: number;
  failure_kind: "temporary" | "not_configured" | "data_invalid" | null;
};

export type PendingDraft = {
  draft_id: string;
  lead_id: string;
  company: string | null;
  contact_name: string | null;
  created_at: string;
};

export type Pending = {
  retry: PendingCustomer[];
  review: PendingRecord[];
  confirm: PendingDraft[];
  processing: PendingCustomer[];
  notes_count: number;
  needs_action: number;
  exhibition_timezone: string;
};

export function loadPending(exhibitionId: string): Promise<Pending> {
  return apiRequest(`/me/pending?exhibition_id=${exhibitionId}`) as Promise<Pending>;
}

export function loadNotes(
  exhibitionId: string,
): Promise<{ items: PendingRecord[]; exhibition_timezone: string }> {
  return apiRequest(`/exhibitions/${exhibitionId}/notes`) as Promise<{
    items: PendingRecord[];
    exhibition_timezone: string;
  }>;
}

export type ReviewTarget =
  { target: "new"; lead_id: string } | { target: "existing"; lead_id: string } | { target: "note" };

/**
 * 提交核对后的文字。`requestId` 由调用方的 `createSubmission()` 给出，重试复用。
 * `account`：打开这一页时登录的账号；别的标签页换了账号时什么都不发（D1，见 `apiRequest`）。
 */
export function submitReview(
  requestId: string,
  record: { id: string; content: string },
  choice: ReviewTarget,
  account?: string,
): Promise<unknown> {
  return apiRequest(
    "/me/pending/review",
    {
      method: "POST",
      body: JSON.stringify({
        request_id: requestId,
        records: [{ message_id: record.id, content: record.content }],
        ...choice,
      }),
    },
    { timeoutMs: 15_000, expectedUser: account },
  );
}

export type CustomerRow = Lead & { draft_data?: LeadFields | null; created_at?: string };

/** 选择客户面板：没输入时最近更新的 20 位；输入后按公司名和联系人搜索（D3）。 */
export function searchCustomers(
  exhibitionId: string,
  q: string,
): Promise<{ items: CustomerRow[]; exhibition_timezone?: string }> {
  const query = q.trim() ? `&q=${encodeURIComponent(q.trim())}` : "";
  return apiRequest(`/exhibitions/${exhibitionId}/leads?limit=20${query}`) as Promise<{
    items: CustomerRow[];
    exhibition_timezone?: string;
  }>;
}

/**
 * 选择客户面板里一位客户的名称（EA-14 第 2 条）：有联系人或公司就写“联系人 · 公司”（草稿优先）；
 * 两样都没有时写“未命名客户 · 03-12 10:14”，和客户详情的标题、客户列表“录入人 · 记录时间”那一行同一个时间：
 * 第一条记录的时间，按展会时区；没有记录时用客户的创建时间。绝不显示 ID。
 */
export function customerLabel(row: CustomerRow, timezone?: string): string {
  const name = customerName(shownFields(row));
  if (name) return name;
  return leadTitle(null, null, row.first_captured_at ?? row.created_at ?? null, timezone);
}

/** 一位客户在列表里显示的值：没确认的用草稿的值（样稿 05、21）。 */
export function shownFields(row: CustomerRow): Partial<LeadFields> {
  const shown: Partial<LeadFields> = { ...(row.confirmed_data ?? {}) };
  for (const [key, value] of Object.entries(row.draft_data ?? {})) {
    if (typeof value === "string" && value.trim()) (shown as Record<string, unknown>)[key] = value;
  }
  return shown;
}

export function customerName(fields: Partial<LeadFields>): string {
  return [fields.contact_name, fields.company].filter((value) => value?.trim()).join(" · ");
}

import { apiRequest } from "./api-client";
import type { Lead } from "./lead-fields";

/**
 * 客户列表（EA-19）的接口形状和几个跨页面的小状态。
 *
 * 筛选、计数、卡片字段都由服务器给（PO：前端不自己推算）：
 * - filter：all / pending（轮到本人确认的；管理员是全队）/ confirmed / mine（卡片上的录入人是本人）；
 * - counts.pending：只在第一页给，翻页时为 null，沿用第一页的值；
 * - q：按公司名和联系人搜索，服务器回显去掉首尾空白后的值。
 */
export type LeadFilter = "all" | "pending" | "confirmed" | "mine";

export const FILTER_LABELS: Record<LeadFilter, string> = {
  all: "全部",
  pending: "待确认",
  confirmed: "已确认",
  mine: "我录的",
};

export type LeadListPage = {
  items: Lead[];
  next_offset: number | null;
  exhibition_timezone?: string;
  counts: { pending: number } | null;
  filter: LeadFilter;
  q: string | null;
};

/** 搜索词最多 100 个字（按 Unicode 码点，去掉首尾空白后；与服务器同一规则）。 */
export const SEARCH_MAX = 100;

/** 去首尾空白后的码点数；超过上限时界面提示，不发请求、不悄悄截断（EA-14 D-05）。 */
export function searchLength(text: string): number {
  return Array.from(text.trim()).length;
}

export function leadListPath(
  exhibitionId: string,
  {
    filter,
    q,
    offset = 0,
    limit = 20,
  }: { filter: LeadFilter; q: string; offset?: number; limit?: number },
): string {
  const params = new URLSearchParams();
  if (filter !== "all") params.set("filter", filter);
  const text = q.trim();
  if (text) params.set("q", text);
  if (offset) params.set("offset", String(offset));
  if (limit !== 20) params.set("limit", String(limit));
  const query = params.toString();
  return `/exhibitions/${exhibitionId}/leads${query ? `?${query}` : ""}`;
}

export async function readLeadPage(
  exhibitionId: string,
  options: { filter: LeadFilter; q: string; offset?: number; limit?: number },
): Promise<LeadListPage> {
  return (await apiRequest(leadListPath(exhibitionId, options))) as LeadListPage;
}

/** 导出前的计数：exportable 已确认（M），unconfirmed 全队从没确认过的（N，PO Q3）。 */
export type ExportSummary = { exportable: number; unconfirmed: number };

export async function readExportSummary(exhibitionId: string): Promise<ExportSummary> {
  return (await apiRequest(`/exhibitions/${exhibitionId}/export/summary`)) as ExportSummary;
}

/**
 * 下载 Excel；返回实际导出和被跳过的条数（响应头 X-Export-Rows、X-Export-Skipped-Rows）。
 * “已导出 M 位”用这里的 rows，不用导出前读的计数：两次读取之间可能有人确认或删除客户（架构师）。
 */
export async function downloadExport(
  exhibitionId: string,
): Promise<{ rows: number; skipped: number }> {
  const { blob, headers } = (await apiRequest(
    `/exhibitions/${exhibitionId}/export.xlsx`,
    {},
    { blob: true, withHeaders: true, timeoutMs: 30000 },
  )) as { blob: Blob; headers: Headers };
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "confirmed-leads.xlsx";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return {
    rows: Number(headers.get("X-Export-Rows") ?? 0) || 0,
    skipped: Number(headers.get("X-Export-Skipped-Rows") ?? 0) || 0,
  };
}

/**
 * 删除后不闪空（EA-14 第 5 条）：离开列表时记下当时的列表，回来时先显示它（去掉刚删除的客户），
 * 再在后台重新读取。只放在内存里：应用内导航时还在，刷新页面后就没有了（那时正常走首次加载）。
 * 按“用户 + 展会”分开，切换账号或展会不会看到别人的列表。
 */
export type ListSnapshot = {
  filter: LeadFilter;
  query: string;
  page: LeadListPage;
  pendingCount: number | null;
};

const snapshots = new Map<string, ListSnapshot>();
const deleted = new Set<string>();

export function rememberList(key: string, snapshot: ListSnapshot): void {
  snapshots.set(key, snapshot);
}

export function recallList(key: string): ListSnapshot | null {
  return snapshots.get(key) ?? null;
}

let deletedNotice: string | null = null;

/**
 * 客户详情删除客户成功后调用：回到列表时这一位不再显示，列表用浮动提示条说“已删除 X”
 * （FloatingToast，不占文档流；原来用外壳的 FlashNotice，它在页面顶部占位，会把列表往下推再弹回，
 * Designer EA-19 复核）。
 */
export function markLeadDeleted(id: string, notice: string): void {
  deleted.add(id);
  deletedNotice = notice;
}

/** 删除后的提示文字。只读不清（同 deletedLeads），列表显示后调用 ``clearDeletedNotice``。 */
export function deletedLeadNotice(): string | null {
  return deletedNotice;
}

export function clearDeletedNotice(): void {
  deletedNotice = null;
}

/**
 * 刚删除、列表还没确认过的客户。只读不清：组件初始化可能被 StrictMode 调两次，
 * 清掉由列表读到新数据后调用 ``clearDeletedLeads``。
 */
export function deletedLeads(): ReadonlySet<string> {
  return deleted;
}

export function clearDeletedLeads(): void {
  deleted.clear();
}

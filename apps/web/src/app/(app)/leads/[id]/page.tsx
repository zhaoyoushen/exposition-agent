import { LeadDetail } from "@/components/lead-detail";

/**
 * 客户详情：“带 ActionBar 的页面”，不显示底部导航（visual-direction §4.3）。
 * 返回条和固定的“确认客户资料”操作栏由 LeadDetail 渲染（EA-18：返回条要拦“未保存离开”，
 * 右端放“待确认”；操作栏随草稿状态变化）。
 */
export default async function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <LeadDetail leadId={id} />;
}

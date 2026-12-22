import { LeadDetail } from "@/components/lead-detail";
import { AppPage, BackBar } from "@/components/shell/app-page";

/**
 * 客户详情：“带 ActionBar 的页面”，不显示底部导航（visual-direction §4.3）。
 * 固定的“确认客户资料”操作栏随 EA-18 重排加入，届时作为 AppPage 的 footer。
 */
export default async function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <AppPage header={<BackBar href="/leads" label="客户列表" />}>
      <LeadDetail leadId={id} />
    </AppPage>
  );
}

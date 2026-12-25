import { FollowupEmailPage } from "@/components/leads/followup-email-page";

/** 客户详情 › 跟进邮件草稿（EA-10）：带 ActionBar，不显示底部导航。 */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <FollowupEmailPage key={id} leadId={id} />;
}

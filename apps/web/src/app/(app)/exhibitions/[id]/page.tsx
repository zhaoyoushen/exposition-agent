import { LegacyExhibitionRedirect } from "@/components/shell/legacy-exhibition-redirect";

/** 旧路由：不再是页面。把该展会设为当前展会，然后跳到客户列表，保证旧链接和书签可用。 */
export default async function LegacyExhibitionPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <LegacyExhibitionRedirect exhibitionId={id} to="/leads" />;
}

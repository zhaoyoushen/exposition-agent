import { LegacyExhibitionRedirect } from "@/components/shell/legacy-exhibition-redirect";

/** 旧路由：展会随手记并入“记录”（ia-and-flows §2）。设为当前展会后跳到记录页。 */
export default async function LegacyNotesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <LegacyExhibitionRedirect exhibitionId={id} to="/record" />;
}

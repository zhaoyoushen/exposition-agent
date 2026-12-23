import { EditExhibition } from "@/components/exhibitions/exhibition-editor";

/** 展会设置：表单页带 ActionBar，不显示底部导航。 */
export default async function ExhibitionSettingsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <EditExhibition key={id} exhibitionId={id} />;
}

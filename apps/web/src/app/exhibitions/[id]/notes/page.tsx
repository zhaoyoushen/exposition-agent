import { Workspace } from "@/components/workspace";

export default async function NotesPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <Workspace exhibitionId={id} section="notes" />;
}

import { NewLead } from "@/components/new-lead";

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <NewLead exhibitionId={id} />;
}

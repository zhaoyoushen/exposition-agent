import { ReviewScreen } from "@/components/inbox/review-page";

/** 核对文字（EA-07）：带底部操作栏的页面，不显示底部导航。`?from=notes` 时从展会笔记打开。 */
export default async function ReviewRoute({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string }>;
}) {
  const { id } = await params;
  const { from } = await searchParams;
  return <ReviewScreen messageId={id} fromNotes={from === "notes"} />;
}

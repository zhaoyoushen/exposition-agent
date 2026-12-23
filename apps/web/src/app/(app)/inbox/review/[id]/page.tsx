import { ReviewPage } from "@/components/inbox/review-page";
import { AppPage, BackBar } from "@/components/shell/app-page";
import { ShellGate } from "@/components/shell/shell-gate";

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
  const fromNotes = from === "notes";
  return (
    <AppPage
      header={
        <BackBar
          href={fromNotes ? "/inbox/notes" : "/inbox"}
          label={fromNotes ? "展会笔记" : "待处理"}
        />
      }
    >
      <ShellGate>
        <ReviewPage messageId={id} fromNotes={fromNotes} />
      </ShellGate>
    </AppPage>
  );
}

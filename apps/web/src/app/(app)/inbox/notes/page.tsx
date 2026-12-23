import { NotesList } from "@/components/inbox/notes-list";
import { AppPage, BackBar } from "@/components/shell/app-page";
import { ShellGate } from "@/components/shell/shell-gate";

/** 展会笔记（EA-07 D3b，样稿 21-10）：本人持有的、当前展会的笔记，之后仍能分配给客户。 */
export default function NotesRoute() {
  return (
    <AppPage header={<BackBar href="/inbox" label="待处理" title="展会笔记" />}>
      <ShellGate>
        <NotesList />
      </ShellGate>
    </AppPage>
  );
}

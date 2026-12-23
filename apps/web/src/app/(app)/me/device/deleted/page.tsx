import { DeletedPage } from "@/components/device/deleted-page";
import { AppPage, BackBar } from "@/components/shell/app-page";

/** 我的 › 这台手机 › 已删除的内容（17-08）。 */
export default function Page() {
  return (
    <AppPage header={<BackBar href="/me" label="我的" title="已删除的内容" />}>
      <DeletedPage />
    </AppPage>
  );
}

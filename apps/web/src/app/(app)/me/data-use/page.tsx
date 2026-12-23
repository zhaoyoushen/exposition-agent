import { DataUsePage } from "@/components/device/data-use-page";
import { AppPage, BackBar } from "@/components/shell/app-page";

/** 我的 › 数据去向说明（EA-17 验收第 8 条，归 EA-20；和首次录音前的面板同一份文字）。 */
export default function Page() {
  return (
    <AppPage header={<BackBar href="/me" label="我的" title="数据去向说明" />}>
      <DataUsePage />
    </AppPage>
  );
}

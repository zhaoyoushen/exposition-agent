"use client";

import { dataUseNotice } from "@/content/data-use-notice";
import { DataUseNoticeBody } from "../record/capture-flow";
import { useShell } from "../shell/shell-provider";

/** 只读页面：联网后按服务器的实际配置显示（§1.2），文字和首次录音前的面板同一份。 */
export function DataUsePage() {
  const { me } = useShell();
  const flow = me?.data_flow ?? null;
  return (
    <div className="mx-auto grid w-full max-w-xl gap-3 px-4 pb-6">
      <h1 className="m-0 text-title font-bold">{dataUseNotice(flow).title}</h1>
      <DataUseNoticeBody flow={flow} />
    </div>
  );
}

"use client";

import { Banner, BannerAction } from "../ui/banner";
import { SpinnerIcon } from "../ui/icons";
import { failureReason, type Processing } from "@/lib/lead-fields";

/**
 * 每位客户一条整理状态横幅（states.md §4.2 B，EA-05+06）。同一时间只有一条，按顺序取：
 * 1. 有记录在整理中：info，没有按钮；
 * 2. 没有整理中的、有失败的：alert，正文两段，按钮“重新整理”放在正文下面；
 * 3. 都整理好了：不显示。
 *
 * 读屏：横幅随状态出现时朗读；父组件用 key 按状态重新挂载，轮询到相同状态不重复朗读。
 */
export function ProcessingBanner({
  processing,
  connectionLost,
  retryReason,
  retrying,
  retryBlocked,
  onRetry,
}: {
  processing: Processing;
  /** 轮询连续读不到：正文换成连接提示，标题和颜色不变。 */
  connectionLost: boolean;
  /** 重新整理被拒绝或没能开始时，替换原因句的文字。 */
  retryReason: string | null;
  retrying: boolean;
  /** 表单有没保存的修改：按钮禁用并提示先保存草稿。 */
  retryBlocked: boolean;
  onRetry: () => void;
}) {
  const n = processing.count;
  if (processing.state === "processing")
    return (
      <Banner tone="info" title={`正在整理 ${n} 条记录`} className="mb-3">
        {connectionLost
          ? "连接不上，暂时看不到最新进度。恢复连接后会自动更新。"
          : "不用等，可以先去记下一位客户。整理好了会显示在这里。"}
      </Banner>
    );
  if (processing.state !== "failed") return null;
  return (
    <Banner
      tone="alert"
      title={`有 ${n} 条记录整理失败`}
      className="mb-3"
      actionPlacement="below"
      action={
        <BannerAction
          placement="below"
          disabled={retrying || retryBlocked}
          aria-busy={retrying || undefined}
          onClick={onRetry}
        >
          {retrying ? (
            <>
              <SpinnerIcon size="xs12" />
              正在提交…
            </>
          ) : (
            "重新整理"
          )}
        </BannerAction>
      }
    >
      <p className="m-0">
        {retryReason ?? failureReason(processing.failure_kind, processing.has_pending_draft)}
      </p>
      <p className="m-0">原文已保存，不会丢。这 {n} 条的内容还没有进到客户资料里。</p>
      {retryBlocked && <p className="m-0 mt-1">请先保存正在编辑的草稿，再重新整理。</p>}
    </Banner>
  );
}

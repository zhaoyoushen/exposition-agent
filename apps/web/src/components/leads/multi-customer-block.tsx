"use client";

import type { RefObject } from "react";
import type { SplitPrompt } from "@/lib/lead-fields";
import { Button } from "../ui/button";

/**
 * 按钮下面的小字（只在有按钮时显示）。选“不是”只记下来统计误报，不用来训练 AI
 * （PO 2026-12-23；Designer 定稿措辞）。改措辞只改这一处。
 */
export const NOT_MULTIPLE_NOTE =
  "同事或我方人员说的话不算客户。选“不是”只记一次提示有误，用来统计提示准不准。";

/**
 * 多位客户的提示块（EA-12，states.md §3.1“多位客户”，样稿 04-02、23-03 至 23-06）。
 *
 * 核对区顶部的一块黄色提示，不用盖住页面的面板：用户要对照原文判断是不是两位客户。
 * 能不能选、能不能拆由服务器给（`can_decide`、`can_split`），这里只照着显示：
 * - 两个都能：两个次按钮（这一屏的主按钮只有底部的“确认客户资料”）；
 * - 只能选“不是”：一个按钮，正文加“这里面有同事录的记录，要拆分请找管理员。”；
 * - 只读查看者：没有按钮，正文加“要由 X 或管理员处理。”，不显示按钮下面的小字。
 */
export function MultiCustomerBlock({
  prompt,
  titleRef,
  undecided,
  deciding,
  error,
  onSplit,
  onNotMultiple,
}: {
  prompt: SplitPrompt;
  titleRef: RefObject<HTMLHeadingElement | null>;
  /** 没选就点了“确认客户资料”（或服务器返回 SPLIT_UNDECIDED）：标题下面一行红字。 */
  undecided: boolean;
  deciding: boolean;
  error: string;
  onSplit: () => void;
  onNotMultiple: () => void;
}) {
  const title =
    prompt.kind === "supplement"
      ? "这条补充里好像提到了另一位客户"
      : `这段记录里好像有 ${prompt.customer_count} 位客户`;
  return (
    <section
      aria-labelledby="multi-customer-title"
      className="mt-4 rounded-lg bg-signal-tint px-4 pt-3.5 pb-4"
    >
      <h3
        id="multi-customer-title"
        ref={titleRef}
        tabIndex={-1}
        className="m-0 text-[15px] leading-[1.4] font-semibold text-signal-ink focus:outline-none"
      >
        {title}
      </h3>
      {undecided ? (
        <p role="alert" className="m-0 mt-1 text-meta font-semibold text-alert-ink">
          请先选一个，再确认。
        </p>
      ) : null}
      <p className="m-0 mt-1.5 text-body text-ink-2">一条资料只能记一位客户。AI 识别到：</p>
      <ul className="m-0 mt-1 list-none p-0">
        {prompt.mentions.map((mention, index) => (
          // 长名字（没有空格的拉丁字母、很长的中文）在块里折行，不撑出横向滚动（打开 v2 前必须
          // 修好的第 4 条）。说明只占名字剩下的宽度（basis-0 grow），至少留 6em，太长照旧省略，
          // 名字再长也看得到说明的开头。名字不长时和原来一样：名字完整，说明跟在后面。
          <li key={index} className="flex min-w-0 items-baseline gap-2 leading-6">
            <span className="min-w-0 text-[15px] font-semibold text-ink [overflow-wrap:anywhere]">
              {mention.name ?? "未说姓名"}
            </span>
            {mention.detail ? (
              <span className="min-w-[6em] grow basis-0 truncate text-meta text-muted">
                {mention.detail}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {/* 附加句在名单后面单独一行（样稿 23-04、23-06，Designer 验收必须改 8）。 */}
      {prompt.can_decide && !prompt.can_split ? (
        <p className="m-0 mt-1 text-body text-ink-2">这里面有同事录的记录，要拆分请找管理员。</p>
      ) : null}
      {!prompt.can_decide ? (
        <p className="m-0 mt-1 text-body text-ink-2">
          要由 {prompt.decider_name ?? "录入人"} 或管理员处理。
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="m-0 mt-2 text-meta text-alert-ink">
          {error}
        </p>
      ) : null}
      {prompt.can_decide ? (
        <>
          <div className="mt-3 grid gap-2">
            {prompt.can_split ? (
              <Button variant="secondary" block disabled={deciding} onClick={onSplit}>
                拆成 {prompt.copy_count} 条，我来分文字
              </Button>
            ) : null}
            <Button variant="secondary" block loading={deciding} onClick={onNotMultiple}>
              不是，只有 1 位客户
            </Button>
          </div>
          <p className="m-0 mt-2 text-meta text-muted">{NOT_MULTIPLE_NOTE}</p>
        </>
      ) : null}
    </section>
  );
}

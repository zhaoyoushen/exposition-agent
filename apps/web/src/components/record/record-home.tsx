"use client";

import { ExhibitionConversation } from "../exhibition-conversation";
import { WithCurrentExhibition } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";

/**
 * 记录首页（过渡版）。EA-17 会把这里重做成“说一位客户”大按钮 + 全屏录音；在那之前，
 * 现有的展会记录（随手记：录音或打字 → 选择新客户 / 已有客户 / 只是展会笔记）放在这里，
 * 它的归属流程就是 PO 定下的“待处理项选归属”的现有版本（ia-and-flows §2 现有页面去向）。
 * 组件本身的样式迁移归 EA-17。
 */
export function RecordHome() {
  const { me } = useShell();
  return (
    <>
      <h1 className="sr-only">记录</h1>
      {/* 旧组件自带 28px 上外边距（.lead-list-panel），外壳顶部条下面不需要，用 *:mt-0 去掉。 */}
      <div className="*:mt-0">
        <WithCurrentExhibition>
          {(exhibition) => (
            <ExhibitionConversation
              key={`public:${me?.user_id}:${exhibition.id}`}
              exhibitionId={exhibition.id}
            />
          )}
        </WithCurrentExhibition>
      </div>
    </>
  );
}

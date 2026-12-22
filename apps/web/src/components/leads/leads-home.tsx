"use client";

import { LeadList } from "../lead-list";
import { WithCurrentExhibition } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";

/**
 * 客户页：当前展会的客户列表。列表组件仍是旧样式，卡片、筛选和搜索归 EA-19。
 * key 带上用户和展会：切换展会或账号时整个列表重建，不会短暂显示上一个展会的客户。
 */
export function LeadsHome() {
  const { me } = useShell();
  return (
    <>
      <h1 className="sr-only">客户</h1>
      {/* 旧组件自带 28px 上外边距（.lead-list-panel），外壳顶部条下面不需要，用 *:mt-0 去掉。 */}
      <div className="*:mt-0">
        <WithCurrentExhibition>
          {(exhibition) => (
            <LeadList key={`${me?.user_id}:${exhibition.id}`} exhibitionId={exhibition.id} />
          )}
        </WithCurrentExhibition>
      </div>
    </>
  );
}

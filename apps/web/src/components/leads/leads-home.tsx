"use client";

import { WithCurrentExhibition } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";
import { LeadList } from "./lead-list";

/**
 * 客户页：当前展会的客户卡片列表（EA-19）。
 * key 带上用户和展会：切换展会或账号时整个列表重建，不会短暂显示上一个展会的客户；
 * 同一个值也是“离开时记下的列表”的键（删除后回来不闪空）。
 * 管理员只影响“待确认”为空时的说明文字；能看到哪些客户由服务器决定。
 */
export function LeadsHome() {
  const { me } = useShell();
  return (
    <>
      <h1 className="sr-only">客户</h1>
      <WithCurrentExhibition>
        {(exhibition) => {
          const key = `${me?.user_id}:${exhibition.id}`;
          return (
            <LeadList
              key={key}
              listKey={key}
              exhibitionId={exhibition.id}
              isAdmin={me?.role === "admin"}
            />
          );
        }}
      </WithCurrentExhibition>
    </>
  );
}

"use client";

/**
 * “看修改前的文字”（EA-07 验收第 6 条，Designer D2，样稿 21-01、21-02；states.md §2、§4.2）。
 *
 * 界面上不叫“原文”（“原文”已经指记录本身的文字）。只有改过的记录才显示：文字按钮（14px/600、ink-2，
 * 可点区域不小于 44×44）点开后在下面展开只读块，小标题“修改前”，neutral-tint 底、ink-2 15px，
 * 任意位置折行；按钮换成“收起”，带 aria-expanded 和 aria-controls。能选中复制，不能编辑。
 *
 * 在客户详情里它和“删除”在同一行：“看修改前的文字 / 收起”靠左，`children`（删除按钮）靠右，
 * 展开块在这一行下面。
 */
import { useState, type ReactNode } from "react";
import { cx, focusRing } from "../ui/cx";

export function OriginalText({
  original,
  id,
  children,
}: {
  /** 修改前的文字；null 表示没改过（不显示按钮，只显示 children）。 */
  original: string | null;
  id: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <div className={cx("flex items-center gap-2", original ? "justify-between" : "justify-end")}>
        {original ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen((value) => !value)}
            className={cx(
              "min-h-11 min-w-11 cursor-pointer bg-transparent px-1 text-meta font-semibold text-ink-2",
              focusRing,
            )}
          >
            {open ? "收起" : "看修改前的文字"}
          </button>
        ) : null}
        {children}
      </div>
      {original && open ? (
        <div id={id} className="rounded-md bg-neutral-tint px-3 py-2 text-ink-2">
          <p className="m-0 text-label font-semibold">修改前</p>
          <p className="m-0 text-[15px] whitespace-pre-wrap [overflow-wrap:anywhere]">{original}</p>
        </div>
      ) : null}
    </>
  );
}

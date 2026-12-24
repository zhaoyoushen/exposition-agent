"use client";

import { cx, focusRing } from "../ui/cx";

/**
 * 客户详情页底部的“更多操作”（EA-20 C17，样稿 11-06）：现在只有“删除这位客户”一行，危险样式。
 *
 * 能不能删除只看接口返回的 `can_delete`（录入人或管理员），前端不自己推算。不能删除时这一行不隐藏，
 * 而是变灰并写明谁能做（样稿 11-06：“只有录入人或管理员”），免得用户以为没有这个功能。
 *
 * 单独成一个组件、只占详情页里的一个位置：EA-18、EA-19、EA-08 的 PR 也在改详情页，
 * 这样合并冲突最小；PO 要求任何版本里都能在详情页删除客户。
 */
export function LeadMoreActions({
  canDelete,
  busy = false,
  onDelete,
}: {
  canDelete: boolean;
  busy?: boolean;
  onDelete: () => void;
}) {
  return (
    <section aria-labelledby="lead-more-actions" className="mt-6 grid gap-2 font-sans">
      <h2 id="lead-more-actions" className="m-0 px-1 text-label font-semibold text-muted">
        更多操作
      </h2>
      <ul className="m-0 list-none overflow-clip rounded-lg bg-surface p-0">
        <li>
          {canDelete ? (
            <button
              type="button"
              aria-haspopup="dialog"
              disabled={busy}
              onClick={onDelete}
              className={cx(
                "flex min-h-14 w-full cursor-pointer items-center bg-transparent px-4 text-left text-body font-semibold text-alert-ink",
                "active:bg-alert-tint disabled:cursor-not-allowed disabled:text-muted",
                focusRing,
                "focus-visible:-outline-offset-3",
              )}
            >
              删除这位客户
            </button>
          ) : (
            <p
              aria-disabled="true"
              className="m-0 flex min-h-14 items-center justify-between gap-3 px-4 text-body text-muted"
            >
              删除这位客户
              <span className="shrink-0 text-meta">只有录入人或管理员</span>
            </p>
          )}
        </li>
      </ul>
    </section>
  );
}

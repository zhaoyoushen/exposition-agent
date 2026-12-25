"use client";

/**
 * 核对页的“名片和口述不一致”（EA-09；states.md §3.2，样稿 25-10 至 25-16、25-24）。
 *
 * - 一直展开、不能折叠，不拦确认：服务器已经按默认选好，这里只让用户看到并能改选；
 * - 只显示，不存状态：选中的是哪一行由字段现在的内容算出来（`lib/card-conflicts.ts`），改选就是改字段，
 *   交给页面按普通修改处理（“你改过”、未保存提醒都照旧）；
 * - 只读的人：看得到、点不了，不显示“已按默认选好”，最后写“要由 X 或管理员处理。”。
 */
import { useId } from "react";
import {
  chooseSource,
  conflictLabel,
  selectedSource,
  type CardConflict,
  type ConflictSource,
} from "@/lib/card-conflicts";
import type { LeadFields } from "@/lib/lead-fields";
import { cx, focusRing } from "../ui/cx";

const SOURCE_LABEL: Record<ConflictSource, string> = { card: "名片", spoken: "口述" };

export function CardConflicts({
  conflicts,
  values,
  onChange,
  readOnly = false,
  deciderName = null,
}: {
  conflicts: CardConflict[];
  values: Partial<LeadFields>;
  onChange: (target: keyof LeadFields, value: string) => void;
  readOnly?: boolean;
  /** 能处理的人的显示名，只读时写在最后一句里。 */
  deciderName?: string | null;
}) {
  const id = useId();
  if (!conflicts.length) return null;
  const single = conflicts.length === 1;
  const title = single
    ? `${conflictLabel(conflicts[0].field)}：名片和口述不一致`
    : `名片和口述有 ${conflicts.length} 处不一致`;
  return (
    <section aria-labelledby={`${id}-title`} className="rounded-md bg-signal-tint px-3.5 py-3">
      <h3 id={`${id}-title`} className="m-0 text-body font-semibold text-signal-ink">
        {title}
      </h3>
      {readOnly ? null : (
        <p className="m-0 mt-1 text-meta text-signal-ink">已按默认选好，不对的点另一个。</p>
      )}
      {conflicts.map((conflict, i) => {
        const selected = selectedSource(conflict, values[conflict.target]);
        const other: ConflictSource = conflict.default === "card" ? "spoken" : "card";
        const label = `${id}-${i}`;
        return (
          <div
            key={`${conflict.field}-${i}`}
            role="radiogroup"
            aria-labelledby={single ? `${id}-title` : label}
            aria-disabled={readOnly || undefined}
            className="mt-2 grid gap-1.5"
          >
            {single ? null : (
              <h4 id={label} className="m-0 mt-1 text-body font-semibold text-ink">
                {conflictLabel(conflict.field)}
              </h4>
            )}
            {[conflict.default, other].map((source) => (
              <label
                key={source}
                className={cx(
                  "flex min-h-12 items-start gap-2.5 rounded-sm border-[1.5px] bg-surface px-3 py-2.5 text-body text-ink",
                  "has-focus-visible:outline-3 has-focus-visible:outline-offset-3 has-focus-visible:outline-flow",
                  selected === source ? "border-booth font-semibold" : "border-transparent",
                  readOnly ? "cursor-default" : "cursor-pointer",
                )}
              >
                <input
                  type="radio"
                  name={label}
                  checked={selected === source}
                  disabled={readOnly}
                  onChange={() =>
                    onChange(
                      conflict.target,
                      chooseSource(conflict, values[conflict.target], source),
                    )
                  }
                  className={cx("sr-only", focusRing)}
                />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{conflict[source]}</span>
                <span className="shrink-0 text-meta font-normal text-muted">
                  {SOURCE_LABEL[source]}
                  {source === conflict.default ? "（默认）" : ""}
                </span>
              </label>
            ))}
            {selected === null ? (
              <p className="m-0 text-meta text-ink-2">你在下面填了别的内容。</p>
            ) : null}
          </div>
        );
      })}
      {readOnly ? (
        <p className="m-0 mt-2 text-meta text-ink-2">
          要由 {deciderName ?? "录入人"} 或管理员处理。
        </p>
      ) : null}
    </section>
  );
}

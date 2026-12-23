"use client";

/**
 * 展会笔记列表（EA-07 验收第 7 条“之后仍能分配”，Designer D3b，样稿 21-10）。
 * 只列本人持有的、当前展会的笔记，按记录时间从新到旧；每行记录时间和文字前两行。
 * 点一行打开核对文字页（第三项“只是展会笔记”已选中），改选别的再开始整理就完成分配。
 */
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatShortTime } from "@/lib/lead-title";
import { loadNotes, type PendingRecord } from "@/lib/pending-api";
import { readFailureText } from "@/lib/request-failure";
import { useShell } from "../shell/shell-provider";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { EmptyState } from "../ui/empty-state";

export function NotesList() {
  const { current } = useShell();
  const [items, setItems] = useState<PendingRecord[] | null>(null);
  const [zone, setZone] = useState<string | undefined>();
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!current) return;
    let active = true;
    loadNotes(current.id)
      .then((body) => {
        if (!active) return;
        setItems(body.items);
        setZone(body.exhibition_timezone);
        setFailure(null);
      })
      .catch((error: unknown) => active && setFailure(readFailureText(error)));
    return () => {
      active = false;
    };
  }, [current, attempt]);
  return (
    <div className="mx-auto grid w-full max-w-xl gap-3 px-4 pb-6">
      <h1 className="m-0 text-title font-bold">展会笔记</h1>
      {failure ? (
        <div role="alert">
          <EmptyState
            title="读取不到展会笔记"
            description={failure}
            action={<Button onClick={() => setAttempt((v) => v + 1)}>重新读取</Button>}
          />
        </div>
      ) : !items ? (
        <p role="status" className="m-0 py-6 text-center text-meta text-muted">
          正在读取…
        </p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line rounded-md border border-line bg-surface p-0">
          {items.map((item) => (
            <li key={item.id}>
              <Link
                href={`/inbox/review/${item.id}?from=notes`}
                className={cx("grid min-h-14 gap-0.5 px-3 py-2.5 text-ink no-underline", focusRing)}
              >
                <span className="text-meta text-muted">
                  {formatShortTime(item.captured_at, zone)}
                </span>
                <span className="line-clamp-2 text-body">{item.content}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

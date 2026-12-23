"use client";

/**
 * 选择客户（EA-07 验收第 7 条，Designer D3a，样稿 21-03 至 21-06；states.md §2）。
 *
 * 只在这条待处理项所属的展会里，按公司名和联系人搜索（`GET /exhibitions/{id}/leads?q=`）。
 * 没输入时列出最近更新的 20 位；输入后 300 毫秒防抖再请求，结果替换列表。打开时焦点在“关闭”，
 * 不自动聚焦搜索框（避免一打开就弹键盘）。每行“联系人 · 公司”，下面小字“国家 · 产品”，行高 ≥ 56px。
 */
import { useEffect, useState } from "react";
import { customerLabel, searchCustomers, shownFields, type CustomerRow } from "@/lib/pending-api";
import { readFailureText } from "@/lib/request-failure";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { Sheet } from "../ui/sheet";

export const SEARCH_DEBOUNCE_MS = 300;

export type ChosenCustomer = { leadId: string; contactName: string | null; company: string | null };

export function SelectCustomerSheet({
  open,
  exhibitionId,
  onClose,
  onChoose,
}: {
  open: boolean;
  exhibitionId: string;
  onClose: () => void;
  onChoose: (customer: ChosenCustomer) => void;
}) {
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<CustomerRow[] | null>(null);
  const [timezone, setTimezone] = useState<string | undefined>(undefined);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    let active = true;
    const timer = window.setTimeout(
      () => {
        searchCustomers(exhibitionId, query)
          .then((body) => {
            if (!active) return;
            setRows(body.items);
            setTimezone(body.exhibition_timezone);
            setFailure(null);
          })
          .catch((error: unknown) => {
            if (active) setFailure(readFailureText(error));
          });
      },
      query ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, exhibitionId, query, attempt]);

  const loading = rows === null && !failure;
  return (
    <Sheet open={open} onClose={onClose} title="选择客户">
      <label htmlFor="customer-search" className="sr-only">
        搜公司、联系人
      </label>
      <input
        id="customer-search"
        type="search"
        value={query}
        placeholder="搜公司、联系人"
        onChange={(event) => setQuery(event.target.value)}
        className="mb-3 min-h-12 w-full rounded-md border border-line-strong bg-surface px-3 text-body text-ink"
      />
      {failure ? (
        <div role="alert" className="grid gap-2">
          <Banner tone="alert" title="读取不到客户">
            {failure}
          </Banner>
          <Button variant="secondary" onClick={() => setAttempt((value) => value + 1)}>
            重新读取
          </Button>
        </div>
      ) : loading ? (
        <ul aria-label="正在读取客户" className="m-0 grid list-none gap-2 p-0">
          {[0, 1, 2].map((key) => (
            <li key={key} className="h-14 animate-pulse rounded-md bg-neutral-tint" />
          ))}
        </ul>
      ) : rows && rows.length === 0 && query.trim() ? (
        <p className="m-0 py-4 text-body text-ink-2 [overflow-wrap:anywhere]">
          没有找到“{query.trim()}”。只按公司名和联系人搜索。
        </p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line p-0">
          {rows?.map((row) => {
            const fields = shownFields(row);
            const detail = [fields.country, fields.product].filter((v) => v?.trim()).join(" · ");
            return (
              <li key={row.id}>
                <button
                  type="button"
                  onClick={() =>
                    onChoose({
                      leadId: row.id,
                      contactName: fields.contact_name ?? null,
                      company: fields.company ?? null,
                    })
                  }
                  className={cx(
                    "grid min-h-14 w-full cursor-pointer content-center bg-transparent px-1 py-2 text-left",
                    focusRing,
                  )}
                >
                  <span className="text-body font-semibold text-ink">
                    {customerLabel(row, timezone)}
                  </span>
                  {detail ? <span className="text-meta text-muted">{detail}</span> : null}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Sheet>
  );
}

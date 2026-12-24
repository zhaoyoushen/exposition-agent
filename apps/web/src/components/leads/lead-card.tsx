import Link from "next/link";
import type { Lead } from "@/lib/lead-fields";
import { cx, focusRing } from "../ui/cx";
import { StatusChip } from "../ui/status-chip";
import { LeadProcessingTag } from "./lead-processing-tag";
import { RecorderLine } from "./record-meta";

/**
 * 客户列表的一张卡片（EA-19，样稿 05-01、22-01，states.md §4“客户列表”）。整张卡片是一个链接，
 * 到客户详情；卡片上没有删除（PO：删除在客户详情里）。
 *
 * 三行：
 * 1. 联系人（600、ink）接公司名（常规、muted），合起来最多两行；右端状态标签（待确认 / ✓ 已确认 / 没有）。
 *    只有公司名时公司名用 600；都没有时写“未命名客户”（不带类型、不带时间，时间在第三行）。
 * 2. “国家 · 产品”，缺一项只写有的那项，都没有不占行。
 * 3. “录入人 · 时间”（RecorderLine，§4.1），右端最多一个标签：整理中 > 整理失败 > 时间已校正（§4.2 E）。
 *
 * 字段全部来自服务器（display、confirmation_state、processing_state），这里不推算。
 */
export function LeadCard({ lead, timezone }: { lead: Lead; timezone: string | undefined }) {
  const display = lead.display ?? {
    company: null,
    contact_name: null,
    country: null,
    product: null,
  };
  const contact = display.contact_name;
  const company = display.company;
  const sub = [display.country, display.product].filter(Boolean).join(" · ");
  const processing =
    lead.processing_state === "processing" || lead.processing_state === "failed"
      ? lead.processing_state
      : null;
  return (
    <Link
      href={`/leads/${lead.id}`}
      className={cx(
        "grid min-h-12 gap-1 px-4 py-3.5 text-inherit no-underline focus-visible:-outline-offset-3",
        focusRing,
        "focus-visible:rounded-lg",
      )}
      data-testid="lead-card"
    >
      <span className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3">
        <span className="line-clamp-2 text-body leading-normal [overflow-wrap:anywhere] text-muted">
          {contact ? (
            <>
              <b className="font-semibold text-ink">{contact}</b>
              {company ? ` ${company}` : null}
            </>
          ) : (
            <b className="font-semibold text-ink">{company || "未命名客户"}</b>
          )}
        </span>
        {lead.confirmation_state === "pending" ? (
          <StatusChip tone="review">待确认</StatusChip>
        ) : lead.confirmation_state === "confirmed" ? (
          <StatusChip tone="confirmed">已确认</StatusChip>
        ) : null}
      </span>
      {sub ? (
        <span className="truncate text-meta leading-normal text-ink-2" title={sub}>
          {sub}
        </span>
      ) : null}
      <RecorderLine
        name={lead.recorder_name ?? ""}
        capturedAt={lead.first_captured_at}
        corrected={lead.first_captured_at_corrected}
        timezone={timezone}
        status={processing ? <LeadProcessingTag state={processing} /> : null}
      />
    </Link>
  );
}

"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { deleteTapGuardBlocks } from "@/lib/delete-tap-guard";
import { timezoneLabel } from "@/lib/exhibition-context";
import { ApiError, apiRequest } from "@/lib/api-client";
import type { Lead } from "@/lib/lead-fields";
import {
  FILTER_LABELS,
  SEARCH_MAX,
  downloadExport,
  leadListPath,
  readExportSummary,
  readLeadPage,
  recallList,
  rememberList,
  searchLength,
  clearDeletedLeads,
  deletedLeads,
  type ExportSummary,
  type LeadFilter,
  type LeadListPage,
} from "@/lib/lead-list";
import { failureCause, isRejection, readFailureReason } from "@/lib/request-failure";
import { Banner, BannerAction } from "../ui/banner";
import { Button, buttonClassName } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { EmptyState } from "../ui/empty-state";
import { FloatingToast } from "../ui/floating-toast";
import { Sheet } from "../ui/sheet";
import { LeadCard } from "./lead-card";
import { useLeadProcessingPoll } from "./lead-processing-tag";

const FILTERS: LeadFilter[] = ["all", "pending", "confirmed", "mine"];
const SEARCH_DELAY_MS = 300;

/** 读取失败时给用户的原因句：明确拒绝（4xx）用服务器的说明，其余按通用文案。 */
function reasonOf(error: unknown): string {
  if (isRejection(error)) return error.message;
  return readFailureReason(failureCause(error));
}

type Toast =
  | { kind: "done"; text: string }
  | { kind: "skipped"; rows: number; skipped: number }
  | { kind: "failed"; reason: string };

/**
 * 客户列表（EA-19，样稿 05、11、12、22，states.md §4“客户列表”、§5）。
 *
 * 顶部：搜索（占满一行，300 毫秒防抖）→ 四个筛选（只有“待确认”带数量，0 时不带）→“导出 Excel”一行 → 卡片。
 * 筛选、计数、卡片字段、导出的数字都由服务器给，这里只照着显示。
 *
 * 读取的几种情况：
 * - 首次进入：骨架行 +“正在读取…”；失败换成出错块（11-04）。
 * - 切换筛选或改搜索词：被点的按钮立刻选中，旧列表原样留着，筛选行下面 2px 细进度条，列表 aria-busy；
 *   结果回来一次替换；失败时旧列表已经不对应新条件，换成出错块。
 * - 从客户详情删除后回来（EA-14 第 5 条）：先显示离开时的列表（去掉删除的那位），后台重新读取；
 *   失败时保留旧列表，上方黄色横幅“客户列表可能不是最新的”（22-03、22-04）。不闪空。
 *
 * 请求按序号丢弃过期结果：快速连点筛选时，只有最后一次的结果会显示。
 */
export function LeadList({
  exhibitionId,
  listKey,
  isAdmin,
}: {
  exhibitionId: string;
  /** 用户 + 展会：离开列表时记下当时的样子，删除后回来先显示它（不闪空）。 */
  listKey: string;
  isAdmin: boolean;
}) {
  const [initial] = useState(() => {
    const deleted = deletedLeads();
    const fromDelete = deleted.size > 0;
    const snapshot = recallList(listKey);
    if (!snapshot) return { snapshot: null, fromDelete };
    const items = snapshot.page.items.filter((item) => !deleted.has(item.id));
    return { snapshot: { ...snapshot, page: { ...snapshot.page, items } }, fromDelete };
  });
  // 从客户详情删除后回来：列表从顶部开始（PO O1）。详情页可能滚得很深，回到列表时浏览器会留在
  // 原来的位置；筛选和搜索词保持不变，只改滚动位置。在绘制前滚，不会先闪一下旧位置。
  useLayoutEffect(() => {
    if (initial.fromDelete) window.scrollTo(0, 0);
  }, [initial.fromDelete]);
  // U2（PO、QA EA-QA-20）：在删除确认面板上连点主按钮，第一下删除并回到列表，后面几下会落在
  // 列表顶部的卡片上，打开另一位客户。从删除回来时，卡片列表和空状态按钮上由指针触发的点击，
  // 在用户停手 400 毫秒之前都吞掉（规则见 lib/delete-tap-guard.ts）。只拦 click，不改
  // pointer-events：滚动、搜索、筛选、横幅的“重新读取”都不拦；键盘激活不拦。
  const swallowEarlyTaps = useCallback(
    (event: React.MouseEvent) => {
      if (!initial.fromDelete || !deleteTapGuardBlocks(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
    },
    [initial.fromDelete],
  );
  const [filter, setFilter] = useState<LeadFilter>(initial.snapshot?.filter ?? "all");
  const [query, setQuery] = useState(initial.snapshot?.query ?? "");
  const [page, setPage] = useState<LeadListPage | null>(initial.snapshot?.page ?? null);
  const [pendingCount, setPendingCount] = useState<number | null>(
    initial.snapshot?.pendingCount ?? null,
  );
  /** 正在读的条件（切换筛选、搜索）；null 表示没有在读。 */
  const [loading, setLoading] = useState(false);
  /** 首次加载或切换失败：出错块。 */
  const [readError, setReadError] = useState<string | null>(null);
  /** 删除后重新读取失败：横幅；reason 为 null 表示第一次失败（只有标题）。 */
  const [stale, setStale] = useState<{ reason: string | null } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [summary, setSummary] = useState<ExportSummary | null>(null);
  const [exportPanel, setExportPanel] = useState<ExportSummary | null>(null);
  const [exporting, setExporting] = useState(false);
  const [preparing, setPreparing] = useState(false);
  const [toast, setToast] = useState<Toast | null>(null);
  const sequence = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);

  const tooLong = searchLength(query) > SEARCH_MAX;
  const [searchText, setSearchText] = useState(query.trim());
  // 输入停 300 毫秒再搜；超长时不搜（字段下面提示），保留上一次的结果。
  useEffect(() => {
    if (tooLong) return;
    const timer = window.setTimeout(() => setSearchText(query.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query, tooLong]);

  const load = useCallback(
    async (
      target: { filter: LeadFilter; q: string },
      mode: "replace" | "refresh",
      limit = 20,
    ): Promise<void> => {
      const mine = ++sequence.current;
      if (mode === "refresh") setRefreshing(true);
      else setLoading(true);
      try {
        const data = await readLeadPage(exhibitionId, { ...target, limit });
        if (mine !== sequence.current) return;
        clearDeletedLeads(); // 新数据里已经没有刚删除的客户
        setPage(data);
        if (data.counts) setPendingCount(data.counts.pending);
        setReadError(null);
        setStale(null);
        setMoreError(null);
      } catch (error) {
        if (mine !== sequence.current) return;
        if (mode === "refresh") {
          // 删除后重新读取失败：保留旧列表，横幅说明可能不是最新的；再失败时加原因句。
          setStale((old) => ({ reason: old ? reasonOf(error) : null }));
        } else {
          setReadError(reasonOf(error));
        }
      } finally {
        if (mine === sequence.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [exhibitionId],
  );

  const refreshSummary = useCallback(() => {
    readExportSummary(exhibitionId)
      .then(setSummary)
      .catch(() => undefined); // 只用于导出行的“已确认 M 位”；点导出时会再读一次
  }, [exhibitionId]);

  // 首次进入：有离开时记下的列表就先显示它，再后台重新读（条数不少于当时已加载的）。
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const snapshot = initial.snapshot;
    if (snapshot) {
      const limit = Math.min(Math.max(snapshot.page.items.length, 20), 100);
      void load({ filter: snapshot.filter, q: snapshot.query.trim() }, "refresh", limit);
    } else {
      void load({ filter, q: searchText }, "replace");
    }
    refreshSummary();
  }, [filter, initial.snapshot, load, refreshSummary, searchText]);

  // 筛选或搜索词变了：重新读第一页（首次进入由上面的 effect 负责）。
  const applied = useRef({ filter, q: searchText });
  useEffect(() => {
    if (applied.current.filter === filter && applied.current.q === searchText) return;
    applied.current = { filter, q: searchText };
    void load({ filter, q: searchText }, "replace");
  }, [filter, searchText, load]);

  // 离开列表时记下当时的样子（删除后回来先显示它）。
  useEffect(() => {
    if (!page) return;
    rememberList(listKey, { filter, query, page, pendingCount });
  }, [listKey, filter, query, page, pendingCount]);

  // 整理中的客户：轮询当前条件的第一页。读到的行整行替换（名字、卡片字段、confirmation_state、
  // 整理状态都可能变了），“待确认”数量也换成新的；没读到、也不在整理的行（例如后面几页）不动，不重排。
  //
  // 正在整理、这次却没读到的行，可能是整理完后不再符合筛选（例如“已确认”里变成了待确认），也可能只是
  // 同事新建的客户把它挤出了第一页（展位上几个人同时记录时常见）。所以不凭“没读到”就删：改读这位
  // 客户的详情（详情带同一套卡片字段），按下面的规则处理（PO、协调者 2026-12-23）：
  // - 404（客户已删除）：去掉；
  // - 按服务器给的新状态明显不属于当前筛选（“已确认”里 confirmation_state 不是 confirmed，
  //   “待确认”里 can_confirm 为 false）：去掉；
  // - 其他（全部、我录的、有搜索词时前端判断不了是否还匹配）：更新这一行；整理结束后它不再是“整理中”，
  //   也就不再为它轮询，直到下次搜索或重新读取。不重新跑整个搜索。
  const checking = useRef(new Set<string>());
  const pageRef = useRef(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);
  const applyRow = useCallback((id: string, next: Lead | null) => {
    setPage((old) => {
      if (!old || !old.items.some((item) => item.id === id)) return old;
      if (next) {
        return { ...old, items: old.items.map((item) => (item.id === id ? next : item)) };
      }
      return {
        ...old,
        items: old.items.filter((item) => item.id !== id),
        // offset 分页：去掉已加载的行后，下一页的起点跟着前移。
        next_offset: old.next_offset === null ? null : Math.max(0, old.next_offset - 1),
      };
    });
  }, []);
  const recheck = useCallback(
    async (row: Lead, current: LeadFilter) => {
      if (checking.current.has(row.id)) return;
      checking.current.add(row.id);
      const mine = sequence.current;
      try {
        const detail = (await apiRequest(`/leads/${row.id}`)) as Lead;
        if (mine !== sequence.current) return; // 列表已经按新条件重读，旧结果作废
        const leaves =
          (current === "confirmed" && detail.confirmation_state !== "confirmed") ||
          (current === "pending" && !detail.can_confirm);
        applyRow(row.id, leaves ? null : rowFromDetail(row, detail));
      } catch (error) {
        if (mine !== sequence.current) return;
        // 客户已经被删除：去掉。其他失败（断网等）不动，下一轮轮询再试。
        if (error instanceof ApiError && error.status === 404) applyRow(row.id, null);
      } finally {
        checking.current.delete(row.id);
      }
    },
    [applyRow],
  );
  const updateRows = useCallback(
    (fresh: { items: Lead[]; counts?: { pending: number } | null }) => {
      const rows = new Map(fresh.items.map((item) => [item.id, item]));
      const current = pageRef.current;
      for (const item of current?.items ?? []) {
        if (item.processing_state === "processing" && !rows.has(item.id))
          void recheck(item, current!.filter);
      }
      setPage(
        (old) => old && { ...old, items: old.items.map((item) => rows.get(item.id) ?? item) },
      );
      if (fresh.counts) setPendingCount(fresh.counts.pending);
    },
    [recheck],
  );
  const pollPath = useMemo(
    () => leadListPath(exhibitionId, { filter, q: searchText }),
    [exhibitionId, filter, searchText],
  );
  useLeadProcessingPoll(pollPath, page?.items ?? [], updateRows);

  async function more() {
    if (!page || page.next_offset === null) return;
    setLoadingMore(true);
    setMoreError(null);
    const mine = sequence.current;
    try {
      const data = await readLeadPage(exhibitionId, {
        filter,
        q: searchText,
        offset: page.next_offset,
      });
      if (mine !== sequence.current) return;
      setPage((old) => {
        if (!old) return data;
        // offset 分页时别人新增了客户，可能读到重复的一行：按 id 去重。
        const seen = new Set(old.items.map((item) => item.id));
        return {
          ...old,
          items: [...old.items, ...data.items.filter((item) => !seen.has(item.id))],
          next_offset: data.next_offset,
        };
      });
    } catch (error) {
      setMoreError(reasonOf(error));
    } finally {
      setLoadingMore(false);
    }
  }

  async function startExport() {
    setPreparing(true);
    setToast(null);
    try {
      const fresh = await readExportSummary(exhibitionId);
      setSummary(fresh);
      if (fresh.exportable === 0) return;
      // 有没确认过的客户时先提示（不拦截）；都确认过就直接导出。
      if (fresh.unconfirmed > 0) setExportPanel(fresh);
      else await runExport();
    } catch (error) {
      setToast({ kind: "failed", reason: reasonOf(error) });
    } finally {
      setPreparing(false);
    }
  }

  async function runExport() {
    setExporting(true);
    try {
      const { rows, skipped } = await downloadExport(exhibitionId);
      setExportPanel(null);
      setToast(
        skipped > 0
          ? { kind: "skipped", rows, skipped }
          : { kind: "done", text: `已导出 ${rows} 位` },
      );
    } catch (error) {
      setExportPanel(null);
      setToast({ kind: "failed", reason: reasonOf(error) });
    } finally {
      setExporting(false);
    }
  }

  function goConfirm() {
    setExportPanel(null);
    setFilter("pending");
    listRef.current?.scrollIntoView?.({ block: "start" });
  }

  function retryRefresh() {
    const limit = Math.min(Math.max(page?.items.length ?? 0, 20), 100);
    void load({ filter, q: searchText }, "refresh", limit);
  }

  const items = page?.items ?? [];
  const firstLoad = page === null && !readError;
  // “这个展会还没有客户”：全部、没有搜索词、确实一位都没有。不显示搜索、筛选、导出（11-02）。
  const noCustomers =
    page !== null && !loading && items.length === 0 && page.filter === "all" && !page.q;
  const filterLabel = FILTER_LABELS[page?.filter ?? filter];

  return (
    <section aria-label="客户列表" className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0">
      {noCustomers ? (
        // 删除了最后一位客户回来时，多按的几下会落在“去记录”上（U2）。
        <div onClickCapture={swallowEarlyTaps}>
          <EmptyState
            title="这个展会还没有客户"
            description="在“记录”里说一位客户，整理确认后会出现在这里。"
            action={
              <Link href="/record" className={buttonClassName({ variant: "primary" })}>
                去记录
              </Link>
            }
          />
        </div>
      ) : (
        <>
          <div className="mt-1 mb-2">
            <label htmlFor="lead-search" className="sr-only">
              搜索客户
            </label>
            <input
              id="lead-search"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜公司、联系人"
              aria-describedby={tooLong ? "lead-search-error" : undefined}
              aria-invalid={tooLong || undefined}
              className={cx(
                // 占位文字是这个输入框唯一的说明，用 muted（白底 5.63:1）。
                "min-h-12 w-full rounded-md border-[1.5px] border-line-strong bg-surface px-3.5 text-body text-ink placeholder:text-muted",
                focusRing,
              )}
            />
            {tooLong ? (
              <p id="lead-search-error" className="m-0 mt-1 text-meta text-alert-ink">
                搜索词最多 {SEARCH_MAX} 个字，现在超出 {searchLength(query) - SEARCH_MAX} 个字。
              </p>
            ) : null}
          </div>
          <div
            role="group"
            aria-label="筛选"
            // 360 宽、待确认三位数时四个按钮也要放在一行里、不越过右边距（Designer EA-19 复核）。
            className="relative flex gap-1.5 pt-0.5 pb-1.5"
            data-loading={loading || undefined}
          >
            {FILTERS.map((value) => {
              const count = value === "pending" && pendingCount ? pendingCount : 0;
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={filter === value}
                  onClick={() => setFilter(value)}
                  className={cx(
                    "min-h-11 min-w-11 cursor-pointer rounded-full border-[1.5px] px-3 text-[15px] whitespace-nowrap tabular-nums",
                    filter === value
                      ? "border-ink bg-ink font-semibold text-white"
                      : "border-line-strong bg-surface text-ink",
                    focusRing,
                  )}
                >
                  {count > 0 ? `${FILTER_LABELS[value]} ${count}` : FILTER_LABELS[value]}
                </button>
              );
            })}
            {loading && page ? (
              // 细进度条画在筛选行的下内边距里，不占布局（22-02）。
              <span
                aria-hidden="true"
                data-testid="filter-progress"
                className="absolute inset-x-0 bottom-px h-0.5 overflow-hidden rounded-full bg-flow-tint"
              >
                <span className="absolute inset-y-0 left-[20%] w-[38%] rounded-full bg-flow" />
              </span>
            ) : null}
          </div>
          <ExportRow
            summary={summary}
            busy={preparing || exporting}
            onExport={() => void startExport()}
          />
          {stale ? (
            <Banner
              tone="warn"
              title="客户列表可能不是最新的"
              className="mb-3"
              action={
                <BannerAction onClick={retryRefresh} disabled={refreshing}>
                  {refreshing ? "正在读取…" : "重新读取"}
                </BannerAction>
              }
            >
              {stale.reason}
            </Banner>
          ) : null}
          <div
            ref={listRef}
            aria-busy={loading || refreshing || firstLoad || undefined}
            onClickCapture={swallowEarlyTaps}
          >
            {firstLoad ? (
              <Skeleton />
            ) : readError ? (
              <div role="alert" className="grid justify-items-center gap-3 px-4 py-10 text-center">
                <h2 className="m-0 text-title font-bold text-ink">读取不到客户列表</h2>
                <p className="m-0 max-w-xs text-meta text-muted">{readError}</p>
                <Button
                  variant="secondary"
                  loading={loading}
                  onClick={() => void load({ filter, q: searchText }, "replace")}
                >
                  {loading ? "正在读取" : "重新读取"}
                </Button>
              </div>
            ) : items.length === 0 && page ? (
              <NoResults
                page={page}
                label={filterLabel}
                isAdmin={isAdmin}
                onSearchAll={() => setFilter("all")}
              />
            ) : (
              <ul
                aria-label="客户"
                className="m-0 list-none overflow-hidden rounded-lg bg-surface p-0"
              >
                {items.map((lead) => (
                  <li key={lead.id} className="border-line [&+&]:border-t">
                    <LeadCard lead={lead} timezone={page?.exhibition_timezone} />
                  </li>
                ))}
              </ul>
            )}
          </div>
          {page && page.next_offset !== null && !readError ? (
            <div className="mt-3 grid justify-items-center gap-1">
              {moreError ? (
                <p role="alert" className="m-0 text-meta text-alert-ink">
                  没读到更多客户。{moreError}
                </p>
              ) : null}
              <Button variant="ghost" loading={loadingMore} onClick={() => void more()}>
                {loadingMore ? "正在读取" : "加载更多客户"}
              </Button>
            </div>
          ) : null}
        </>
      )}
      <Sheet
        open={exportPanel !== null}
        onClose={() => setExportPanel(null)}
        busy={exporting}
        title="导出 Excel"
        description={
          exportPanel
            ? `导出只含已确认的 ${exportPanel.exportable} 位，还有 ${exportPanel.unconfirmed} 位没有确认过。`
            : null
        }
      >
        <div className="flex flex-col gap-3">
          <Button size="lg" block loading={exporting} onClick={() => void runExport()}>
            {exporting ? "正在生成表格…" : `导出 ${exportPanel?.exportable ?? 0} 位`}
          </Button>
          <Button variant="secondary" block onClick={goConfirm}>
            先去确认
          </Button>
          <p className="m-0 text-meta text-muted">
            表里包含记录时间
            {page?.exhibition_timezone
              ? `（${timezoneLabel(page.exhibition_timezone, new Date())}）`
              : ""}
            、展会名称和录入人。
          </p>
        </div>
      </Sheet>
      {/* 位置由外壳的底部栏高度决定（PR #46 的 FloatingToast）：浮在底部导航上面，不盖住它。 */}
      <FloatingToast
        tone={toast?.kind === "failed" ? "fail" : "ink"}
        stays={toast?.kind === "skipped" || toast?.kind === "failed"}
        onHide={() => setToast(null)}
        text={
          toast?.kind === "done"
            ? toast.text
            : toast?.kind === "skipped"
              ? `已导出 ${toast.rows} 位。另有 ${toast.skipped} 位客户的资料有问题，没有导出，请截图告诉团队管理员。`
              : toast?.kind === "failed"
                ? `导出没成功。${toast.reason}`
                : null
        }
        action={
          toast?.kind === "skipped"
            ? { label: "知道了", onClick: () => setToast(null) }
            : toast?.kind === "failed"
              ? { label: "重试", onClick: () => void startExport() }
              : undefined
        }
      />
    </section>
  );
}

/** “导出 Excel”一行（样稿 05、12-03）：没有已确认客户时变灰并写原因，不隐藏。 */
function ExportRow({
  summary,
  busy,
  onExport,
}: {
  summary: ExportSummary | null;
  busy: boolean;
  onExport: () => void;
}) {
  const none = summary !== null && summary.exportable === 0;
  return (
    <div className="mt-1 mb-2.5 flex min-h-13 items-center justify-between rounded-md bg-surface pr-1.5 pl-4 text-[15px]">
      <span className={none ? "text-muted" : "text-ink"}>
        导出 Excel{" "}
        <small className="text-meta text-muted">
          {summary === null
            ? null
            : none
              ? "还没有已确认的客户"
              : `已确认 ${summary.exportable} 位`}
        </small>
      </span>
      {/* 文字按钮，展位深绿（样稿 05、12 的 .btn.text）。 */}
      <Button
        variant="ghost"
        className="enabled:text-booth-deep aria-busy:text-booth-deep"
        disabled={none}
        loading={busy}
        onClick={onExport}
      >
        导出
      </Button>
    </div>
  );
}

/** 搜索或筛选没有结果（11-03）；“待确认”为空且没有搜索词时按成员 / 管理员分开写（22-06、22-07）。 */
function NoResults({
  page,
  label,
  isAdmin,
  onSearchAll,
}: {
  page: LeadListPage;
  label: string;
  isAdmin: boolean;
  onSearchAll: () => void;
}) {
  if (!page.q && page.filter === "pending") {
    return isAdmin ? (
      <EmptyState title="没有待确认的客户" />
    ) : (
      <EmptyState title="没有等你确认的客户" description="其余的要由录入的同事或管理员确认。" />
    );
  }
  if (!page.q) {
    return (
      <EmptyState
        title={`“${label}”里没有客户`}
        action={
          <Button variant="secondary" onClick={onSearchAll}>
            看全部客户
          </Button>
        }
      />
    );
  }
  const scoped = page.filter !== "all";
  return (
    <EmptyState
      // 搜索词可能是很长、不带空格的邮箱：任意位置折行，不撑宽页面。
      title={
        <span className="[overflow-wrap:anywhere]">
          {scoped ? `“${label}”里没有找到 “${page.q}”` : `没有找到 “${page.q}”`}
        </span>
      }
      description={
        scoped
          ? "只按公司名和联系人搜索。可以换个写法，或在全部客户里找。"
          : "只按公司名和联系人搜索。可以换个写法。"
      }
      action={
        scoped ? (
          <Button variant="secondary" onClick={onSearchAll}>
            在全部客户里搜
          </Button>
        ) : undefined
      }
    />
  );
}

/** 首次加载：三张骨架卡片 +“正在读取…”（通用规则，不整页转圈）。 */
function Skeleton() {
  return (
    <div>
      <p role="status" className="m-0 mb-2 text-meta text-muted">
        正在读取…
      </p>
      <ul aria-hidden="true" className="m-0 list-none overflow-hidden rounded-lg bg-surface p-0">
        {[0, 1, 2].map((index) => (
          <li key={index} className="grid gap-2 border-line px-4 py-3.5 [&+&]:border-t">
            <span className="h-4 w-3/5 rounded-sm bg-neutral-tint" />
            <span className="h-3.5 w-2/5 rounded-sm bg-neutral-tint" />
            <span className="h-3.5 w-1/3 rounded-sm bg-neutral-tint" />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 用客户详情更新列表里的一行：只取卡片用得到的字段，详情的记录、草稿不放进列表。 */
function rowFromDetail(row: Lead, detail: Lead): Lead {
  return {
    ...row,
    confirmed_data: detail.confirmed_data,
    has_draft: detail.draft !== null,
    confirmation_state: detail.confirmation_state,
    display: detail.display,
    can_confirm: detail.can_confirm,
    processing_state: detail.processing?.state ?? row.processing_state,
    recorder_name: detail.recorder_name,
    first_captured_at: detail.first_captured_at,
    first_captured_at_corrected: detail.first_captured_at_corrected,
  };
}

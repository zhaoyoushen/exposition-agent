"use client";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { withoutRefresh } from "@/lib/failure-text";
import { apiRequest } from "@/lib/api-client";
import { countsChanged } from "@/lib/counts-changed";
import {
  leadFields,
  type Draft,
  type Lead,
  type LeadMessage,
  type Processing,
} from "@/lib/lead-fields";
import { markLeadDeleted } from "@/lib/lead-list";
import { leadTitle } from "@/lib/lead-title";
import { RecordTitleLine } from "./leads/record-meta";
import { useShell } from "./shell/shell-provider";
import { useStillHere } from "./shell/use-still-here";
import { LeadAppend, LeadAppendLayer, useLeadAppend } from "./leads/lead-append";
import { OriginalText } from "./leads/original-text";
import {
  DeleteRecordSheet,
  type DeleteFailure,
  type DeletePhase,
} from "./leads/delete-record-sheet";
import { failureCause, isRejection, retryUnclearReason } from "@/lib/request-failure";
import { setFlashNotice, showFlashNotice } from "@/lib/flash-notice";
import { DeleteLeadSheet } from "./leads/delete-lead-sheet";
import { LeadMoreActions } from "./leads/lead-more-actions";
import { ProcessingBanner } from "./leads/processing-banner";
import { AppPage, BackBar } from "./shell/app-page";
import { DraftReview } from "./leads/draft-review";
import { ActionBar } from "./ui/action-bar";
import { Button, buttonClassName } from "./ui/button";
import { FloatingToast } from "./ui/floating-toast";
import { StatusChip } from "./ui/status-chip";

/**
 * 客户详情。有待确认草稿时是核对确认页（EA-18，`leads/draft-review.tsx`），否则是已确认资料 /
 * 等待整理。页面骨架（返回条、操作栏）在这里渲染：核对页的返回条要拦“未保存离开”、右端放“待确认”。
 * 登录检查由已登录外壳 (app) 负责，这里不再重复。
 * 同一路由切换账号也重建状态（key 带用户 id），旧用户的字段不会短暂显示给新用户。
 */
export function LeadDetail({ leadId }: { leadId: string }) {
  const { userId } = useShell();
  return <Editor key={`${userId}:${leadId}`} leadId={leadId} />;
}

/** 轮询间隔：有记录在整理中时 3–5 秒读一次（states.md §4.2 C）。 */
const POLL_MS = 4000;
/** 连续读不到几次算“连接不上”。 */
const POLL_FAILURES = 3;
const IDLE: Processing = {
  state: "idle",
  count: 0,
  run_id: null,
  error_code: null,
  failure_kind: null,
  has_pending_draft: false,
};

function Editor({ leadId }: { leadId: string }) {
  const router = useRouter();
  const { status: shellStatus, current, switchExhibition } = useShell();
  const [lead, setLead] = useState<Lead | null>(null);
  const [error, setError] = useState("");
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [deleting, setDeleting] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  // 轮询读到更新的草稿、而表单有没保存的修改：先不替换表单，存在这里（states.md §4.2 C）。
  const [newerLead, setNewerLead] = useState<Lead | null>(null);
  const [connectionLost, setConnectionLost] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryReason, setRetryReason] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<LeadMessage | null>(null);
  const [deletePhase, setDeletePhase] = useState<DeletePhase>("idle");
  const [deleteFailure, setDeleteFailure] = useState<DeleteFailure | null>(null);
  // PO 决定：放弃修改载入新结果后、删除成功后，焦点分别落到这两个标题（tabindex=-1）。
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const sourceHeading = useRef<HTMLHeadingElement>(null);
  const focusAfterRender = useRef<"review" | "source" | "title" | null>(null);
  // 只为在读取完成后再渲染一次、让上面的焦点 effect 运行（值本身不用）。
  const [, setFocusTick] = useState(0);
  const draftDirtyRef = useRef(false);
  const heldRef = useRef(false);
  const leadRef = useRef<Lead | null>(null);
  const failures = useRef(0);
  // 重新整理的提交编号绑定到客户（EA-22 修订）：没收到明确结果前重试复用同一个编号。
  const attemptId = useRef<string | null>(null);
  const alive = useRef(true);
  const stillHere = useStillHere();

  /**
   * 收下服务器的客户状态。表单有没保存的修改且草稿换了：不替换表单（保留旧草稿），
   * 记下新结果，由“放弃我的修改，载入新结果”载入。整理中 → 全部整理好：4 秒提示条。
   */
  const accept = useCallback((data: Lead) => {
    // 老版本服务器没有 processing 字段：按“全部整理好”处理，不让页面崩溃。
    data = { ...data, processing: data.processing ?? IDLE };
    const previous = leadRef.current;
    // 表单有没保存的修改时不弹：表单上方已经写着“你正在改的是旧的一份”（Designer 复核第 8 处）。
    if (
      previous?.processing.state === "processing" &&
      data.processing.state === "idle" &&
      data.draft &&
      !draftDirtyRef.current
    )
      setToast("整理好了，请核对。");
    const formDraft = previous?.draft;
    const changed =
      formDraft && (data.draft?.id !== formDraft.id || data.draft?.revision !== formDraft.revision);
    // 表单有没保存的修改，或刚收到 409、用户还没在面板或那一行上按按钮（heldRef）：不替换表单，
    // 新的状态（新草稿，或已确认、没有草稿）先存起来，由“放弃我的修改，……”载入（Designer 验收必须改 1）。
    if ((draftDirtyRef.current || heldRef.current) && changed) {
      setNewerLead(data);
      data = { ...data, draft: formDraft };
    } else {
      setNewerLead(null);
    }
    leadRef.current = data;
    setLead(data);
  }, []);

  useEffect(() => {
    alive.current = true;
    let active = true;
    apiRequest(`/leads/${leadId}`)
      .then((data) => {
        if (active) accept(data as Lead);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
      alive.current = false;
    };
  }, [leadId, reload, accept]);

  // 有记录在整理中时轮询；没有了就停。轮询只更新状态和结果，不动滚动位置、焦点和输入框。
  const processingNow = lead?.processing.state === "processing";
  useEffect(() => {
    if (!processingNow) return;
    const timer = window.setInterval(() => {
      apiRequest(`/leads/${leadId}`)
        .then((data) => {
          failures.current = 0;
          setConnectionLost(false);
          if (alive.current) accept(data as Lead);
        })
        .catch(() => {
          failures.current += 1;
          if (failures.current >= POLL_FAILURES) setConnectionLost(true);
        });
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [processingNow, leadId, accept]);

  // 放弃修改载入新结果、删除成功之后，等新内容渲染完再移焦点（标题 tabindex=-1，读屏会读出）。
  useEffect(() => {
    const target = focusAfterRender.current;
    if (!target) return;
    // "title"：页面标题（核对页和详情页各自的 h1），只能用代码聚焦、不进 Tab 顺序。
    const heading =
      target === "title"
        ? document.querySelector<HTMLElement>("h1")
        : target === "review"
          ? reviewHeading.current
          : sourceHeading.current;
    if (!heading) return;
    focusAfterRender.current = null;
    if (target === "title" && !heading.hasAttribute("tabindex")) {
      heading.setAttribute("tabindex", "-1");
      heading.classList.add("focus:outline-none");
    }
    heading.focus();
  });

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // 直接打开客户链接时，当前展会跟着这位客户走：返回“客户”列表看到的是同一个展会。
  const leadExhibitionId = lead?.exhibition_id;
  useEffect(() => {
    if (shellStatus === "ready" && leadExhibitionId && current?.id !== leadExhibitionId)
      void switchExhibition(leadExhibitionId);
  }, [shellStatus, leadExhibitionId, current?.id, switchExhibition]);

  async function refresh() {
    const data = (await apiRequest(`/leads/${leadId}`)) as Lead;
    if (alive.current) accept(data);
    return data;
  }

  function markClean() {
    draftDirtyRef.current = false;
    heldRef.current = false;
    setDraftDirty(false);
  }

  /** 收到 409：在用户按面板或那一行上的按钮之前，读取到的新数据不替换表单。 */
  const holdForm = useCallback(() => {
    heldRef.current = true;
  }, []);

  /**
   * 存草稿成功：用保存请求返回的那一份更新表单（revision 跟着变），不依赖之后的重新读取——
   * 读取失败或比用户接着输入还晚回来，都不会覆盖输入，也不会让下一次保存拿着旧版本被当成冲突
   * （Designer 验收必须改 3、4）。重新读取由核对页自己发起并提示失败。
   */
  function savedDraft(saved?: Draft) {
    markClean();
    if (!saved || !leadRef.current) return;
    const next = { ...leadRef.current, draft: saved };
    leadRef.current = next;
    setNewerLead(null);
    setLead(next);
  }

  // 核对页报告“表单有没保存的修改”：轮询来了新草稿时不替换表单（§4.2 C），补充和重新整理禁用。
  const onDirtyChange = useCallback((dirty: boolean) => {
    draftDirtyRef.current = dirty;
    setDraftDirty(dirty);
  }, []);

  /** 放弃表单里没保存的修改，载入新的整理结果（不再确认，按钮上的字已说明后果）。 */
  // “看最新的资料”之后重新挂载核对页：同一份草稿（revision 没变）时表单也要换回服务器的值。
  const [reviewMount, setReviewMount] = useState(0);

  /**
   * “这条记录已经被拆分了”面板的“看最新的资料”（EA-12 v2 第 5 条）：放弃这一页的修改，
   * 读取客户、换上最新内容（提示块消失），焦点到页面标题。读取失败原样抛出，由面板显示原因；
   * 404（客户随拆分删除了）也抛出，由核对页离开页面。
   */
  async function discardAndReload() {
    const data = (await apiRequest(`/leads/${leadId}`)) as Lead;
    if (!alive.current) return;
    markClean();
    setNewerLead(null);
    focusAfterRender.current = "title";
    setReviewMount((n) => n + 1);
    accept(data);
  }

  function loadNewer() {
    markClean();
    focusAfterRender.current = "review";
    const next = newerLead;
    setNewerLead(null);
    if (next) {
      leadRef.current = next;
      setLead(next);
    }
    void refresh().catch(() => undefined);
  }

  async function retry() {
    if (!lead) return;
    setRetrying(true);
    // 原因句保持上一次的，直到有新的结果（不闪回默认的原因句，Designer 复核第 5 处）。
    const key = attemptId.current ?? crypto.randomUUID();
    attemptId.current = key;
    try {
      const result = (await apiRequest(`/leads/${lead.id}/process`, {
        method: "POST",
        body: JSON.stringify({ attempt_id: key }),
      })) as { processing: Processing };
      attemptId.current = null;
      setRetryReason(null);
      setLead((old) => (old ? { ...old, processing: result.processing } : old));
      await refresh().catch(() => undefined);
    } catch (err) {
      if (isRejection(err)) {
        attemptId.current = null;
        setRetryReason(withoutRefresh(err.message));
      } else {
        // 没有明确结果：先读一次状态，已经在整理中就按整理中显示；原因句按第一次失败的原因选。
        const cause = failureCause(err);
        const data = await refresh().catch(() => null);
        if (data?.processing.state === "processing") setRetryReason(null);
        else setRetryReason(retryUnclearReason(cause, data !== null));
      }
    } finally {
      setRetrying(false);
    }
  }

  async function confirmDelete() {
    const target = deleteTarget;
    if (!target) return;
    setDeletePhase("deleting");
    try {
      await apiRequest(`/lead-messages/${target.id}`, { method: "DELETE" });
      setDeletePhase("idle");
      finishDelete(target);
    } catch (err) {
      if (isRejection(err)) {
        setDeletePhase("idle");
        setDeleteFailure({ kind: "rejected", message: withoutRefresh(err.message) });
      } else {
        await recheckDelete();
      }
    }
  }

  /** 删除结果不明确：重新读取这位客户；记录不在了就按成功处理（Designer 复核第 3 处）。 */
  async function recheckDelete() {
    const target = deleteTarget;
    if (!target) return;
    setDeletePhase("checking");
    try {
      const data = await refresh();
      setDeletePhase("idle");
      if (data.messages.some((item) => item.id === target.id))
        setDeleteFailure({ kind: "still_there" });
      else finishDelete(target);
    } catch (err) {
      setDeletePhase("idle");
      setDeleteFailure({ kind: "unknown", cause: failureCause(err) });
    }
  }

  function finishDelete(target: LeadMessage) {
    countsChanged("now");
    setDeleteTarget(null);
    setDeleteFailure(null);
    setToast(`已删除第 ${target.sequence} 条记录`);
    // 草稿可能已作废或要重建：表单里没保存的修改已经在确认面板里提醒过。
    if (target.delete_effect !== "none") markClean();
    // 读取完再移焦点：草稿作废后页面从核对布局换成详情布局，“交流原文”标题是新的元素（EA-18）。
    const focusSource = () => {
      focusAfterRender.current = "source";
      setFocusTick((tick) => tick + 1);
    };
    void refresh().then(focusSource, focusSource);
  }

  async function editConfirmed() {
    if (!lead) return;
    setBusy(true);
    setError("");
    try {
      await apiRequest(`/leads/${lead.id}/drafts`, {
        method: "POST",
        body: JSON.stringify({ base_version: lead.version }),
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建草稿失败。");
    } finally {
      setBusy(false);
    }
  }

  async function older() {
    if (!lead?.older_messages_before) return;
    setBusy(true);
    try {
      const page = (await apiRequest(
        `/conversations/${lead.conversation_id}/messages?before=${lead.older_messages_before}`,
      )) as { items: LeadMessage[]; next_before: number | null };
      const next = {
        ...lead,
        messages: [...page.items, ...lead.messages],
        older_messages_before: page.next_before,
      };
      leadRef.current = next;
      setLead(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "历史加载失败。");
    } finally {
      setBusy(false);
    }
  }

  // 状态放在这里，不放在 `records` 里：页面换成新的整理结果时，正在打的字、录的音不能跟着卸载。
  // 确认成功会离开这一页，开着的打字屏、录音屏会一起关掉，所以确认和“补充一条”同一时刻只能有一个。
  // 点的那一刻就要知道：两次点按可能都发生在重新渲染之前，那时按钮还没禁用，只看 state 两个都会开始，
  // 所以判断用 ref，state 只管按钮的样子。
  // 用计数不用布尔：核对页被换掉以后还能再点一次确认，先结束的那次不能把另一次的也放开。
  const confirmsRef = useRef(0);
  const [confirms, setConfirms] = useState(0);
  const append = useLeadAppend({
    leadId,
    mayOpen: () => confirmsRef.current === 0,
    onUploaded: () => void refresh().catch(() => undefined),
  });

  function onConfirming(confirming: boolean): boolean {
    if (confirming && append.isOpen()) return false;
    confirmsRef.current += confirming ? 1 : -1;
    setConfirms(confirmsRef.current);
    return true;
  }

  const edited = !!lead?.draft && (lead.draft.revision > 1 || draftDirty);
  const timezone = lead ? leadTimezone(lead, current) : undefined;
  const title = lead
    ? leadTitle(lead.draft?.candidate_data, lead.confirmed_data, lead.first_captured_at, timezone)
    : "客户记录";
  const banner = lead ? (
    <ProcessingBanner
      key={`${lead.processing.state}:${lead.processing.count}`}
      processing={lead.processing}
      connectionLost={connectionLost}
      retryReason={retryReason}
      retrying={retrying}
      retryBlocked={draftDirty}
      onRetry={() => void retry()}
    />
  ) : null;

  // 记录时间线和补充（states.md §4.2 A、D，EA-07 的 LeadAppend）：核对页放在字段组之后，详情页照旧。
  const records = lead ? (
    <>
      <section className="panel mt-6">
        <h2 ref={sourceHeading} tabIndex={-1} className="focus:outline-none">
          交流原文
        </h2>
        <LeadAppend append={append} blocked={busy || draftDirty} leaving={confirms > 0} />
        {lead.messages.length ? (
          <>
            {lead.older_messages_before && (
              <button className="text-button" disabled={busy} onClick={older}>
                加载更早记录
              </button>
            )}
            {lead.messages.map((message) => (
              <article
                className="history-message"
                key={message.id}
                aria-label={`第 ${message.sequence} 条记录`}
              >
                {/* 标题行（EA-02b）左边折行，整理状态标签留在第一行右端（EA-05+06）。 */}
                <div className="mt-5 flex items-start justify-between gap-2 [&>p]:mt-0 [&>p]:min-w-0">
                  <RecordTitleLine
                    sequence={message.sequence}
                    name={message.created_by_name}
                    capturedAt={message.captured_at ?? message.recorded_at}
                    corrected={message.captured_at_corrected}
                    timezone={timezone}
                  />
                  <RecordStateChip state={message.processing_state} />
                </div>
                <pre className="source-text">{message.content}</pre>
                {message.can_delete || changedText(message) ? (
                  <OriginalText
                    original={changedText(message) ? message.original_content! : null}
                    id={`original-${message.id}`}
                  >
                    {message.can_delete ? (
                      <button
                        type="button"
                        className="min-h-11 min-w-11 cursor-pointer bg-transparent px-1 text-meta font-semibold text-ink-2"
                        aria-label={`删除第 ${message.sequence} 条记录`}
                        onClick={() => {
                          setDeleteFailure(null);
                          setDeleteTarget(message);
                        }}
                      >
                        删除
                      </button>
                    ) : null}
                  </OriginalText>
                ) : null}
              </article>
            ))}
          </>
        ) : null}
      </section>
      {/* 触控区至少 44px（总体验收 1）：min-h-11 撑高点击区域，上下负外边距抵消多出的高度，
          文字位置和前后元素都不动。 */}
      <button
        className="text-button inline-flex min-h-11 items-center self-start my-[-3.6px]"
        disabled={busy}
        onClick={() => {
          setError("");
          setReload((v) => v + 1);
        }}
      >
        重新加载记录
      </button>
      {/* EA-20 C17：删除客户在“更多操作”里，先确认（delete-lead-sheet.tsx）。 */}
      <LeadMoreActions canDelete={lead.can_delete !== false} onDelete={() => setDeleting(true)} />
      <DeleteLeadSheet
        leadId={lead.id}
        name={leadName(lead)}
        open={deleting}
        onClose={() => setDeleting(false)}
        onDeleted={() => {
          // EA-19：回到列表时先显示离开时的列表（去掉这一位）再后台重新读取，不闪空（EA-14
          // 第 5 条），并从顶部开始（O1）。“已删除 X”只由外壳的 FlashNotice 显示一次。
          markLeadDeleted(lead.id);
          const name = leadName(lead);
          onDirtyChange(false);
          const notice = name ? `已删除 ${name}` : "已删除这位客户";
          if (!stillHere()) {
            showFlashNotice(notice);
            return;
          }
          setFlashNotice(notice);
          router.replace("/leads");
        }}
      />
      <DeleteRecordSheet
        sequence={deleteTarget?.sequence ?? null}
        effect={deleteTarget?.delete_effect ?? "none"}
        edited={edited}
        phase={deletePhase}
        failure={deleteFailure}
        onConfirm={() => void confirmDelete()}
        onRecheck={() => void recheckDelete()}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteFailure(null);
        }}
      />
      <FloatingToast text={toast} />
      {error && (
        <p role="alert" className="error-message">
          {/* 这时客户已经读出来，下面的草稿可能有没保存的修改。 */}
          {withoutRefresh(error)}
        </p>
      )}
    </>
  ) : null;

  const page =
    lead?.draft && lead.draft.status !== "confirmed" && lead.draft.status !== "superseded" ? (
      <DraftReview
        key={`${lead.draft.id}:${reviewMount}`}
        lead={lead}
        draft={lead.draft}
        newerDraft={newerLead?.draft ?? null}
        timezone={timezone}
        title={title}
        backHref="/leads"
        banner={banner}
        records={records}
        reviewHeadingRef={reviewHeading}
        onDirtyChange={onDirtyChange}
        onConfirming={onConfirming}
        stillHere={stillHere}
        onLoadNewer={loadNewer}
        refresh={refresh}
        onHold={holdForm}
        onSaved={savedDraft}
        onToast={setToast}
        onDiscardAndReload={discardAndReload}
      />
    ) : (
      <AppPage
        header={<BackBar href="/leads" label="客户列表" />}
        footer={
          // EA-10（states.md §6.1，24-01）：只在“已确认资料”视图；团队里每个人都能用，整理中、失败时照常在。
          lead?.confirmed_data ? (
            <ActionBar label="客户操作">
              <Link
                href={`/leads/${lead.id}/email`}
                prefetch={false}
                className={buttonClassName({ size: "lg", block: true })}
              >
                写跟进邮件
              </Link>
            </ActionBar>
          ) : undefined
        }
      >
        {lead && <p className="eyebrow">{lead.exhibition_name} · 当前客户</p>}
        <h1 className="m-0 mt-1 mb-3 text-name font-bold [overflow-wrap:anywhere]">
          <TitleText text={title} />
        </h1>
        {banner}
        {!lead ? (
          error ? (
            // 读取失败：原因句下面一个“再试一次”（Designer 验收必须改 6；main 在这里有“重新加载记录”）。
            <div className="grid justify-items-start gap-2">
              <p role="alert" className="error-message m-0">
                {error}
              </p>
              <Button
                variant="secondary"
                onClick={() => {
                  setError("");
                  setReload((v) => v + 1);
                }}
              >
                再试一次
              </Button>
            </div>
          ) : (
            <p>正在加载…</p>
          )
        ) : (
          <>
            <section className="panel">
              <h2 ref={reviewHeading} tabIndex={-1} className="focus:outline-none">
                {lead.confirmed_data ? "已确认资料" : "等待整理结果"}
              </h2>
              {lead.confirmed_data ? (
                <>
                  <dl className="lead-values">
                    {leadFields.map(([field, label]) => (
                      <div key={field}>
                        <dt>{label}</dt>
                        <dd>{lead.confirmed_data?.[field] || "未提供"}</dd>
                      </div>
                    ))}
                  </dl>
                  <button className="button secondary" disabled={busy} onClick={editConfirmed}>
                    编辑已确认资料
                  </button>
                </>
              ) : (
                <p>成功整理后，可以逐项检查、修改并确认。尚未确认的信息不会导出。</p>
              )}
            </section>
            {records}
          </>
        )}
      </AppPage>
    );

  // 采集界面是页面的兄弟节点，位置和 key 固定：上面的页面换成另一棵时，React 保留它的状态和 DOM（EA-DEVICE-07）。
  return (
    <>
      <Fragment key="page">{page}</Fragment>
      {lead ? (
        <LeadAppendLayer
          key="append"
          append={append}
          leadId={lead.id}
          conversationId={lead.conversation_id}
          leadName={namedTitle(lead)}
          exhibitionName={lead.exhibition_name}
        />
      ) : null}
    </>
  );
}

/** 记录标题行右端的状态标签：已整理不显示（states.md §4.2 A）。 */
function RecordStateChip({ state }: { state?: LeadMessage["processing_state"] }) {
  if (state === "processing")
    return (
      <StatusChip tone="processing" className="shrink-0">
        整理中
      </StatusChip>
    );
  if (state === "failed")
    return (
      <StatusChip tone="failed" className="shrink-0">
        整理失败
      </StatusChip>
    );
  return null;
}

/** “未命名客户 · 03-12 10:14”里的时间用等宽数字（样稿 18-02）；其他标题原样显示。 */
function TitleText({ text }: { text: string }) {
  const prefix = "未命名客户 · ";
  if (!text.startsWith(prefix)) return <>{text}</>;
  return (
    <>
      {prefix}
      <span className="tabular-nums">{text.slice(prefix.length)}</span>
    </>
  );
}

/** 展会时区：详情接口带 exhibition_timezone（EA-02b）；旧响应退回外壳的当前展会。 */
/** 这位客户已有的名称（草稿优先）；还没有名称时 null（删除后告知写“未命名客户”）。 */
function namedTitle(lead: Lead): string | null {
  const title = leadTitle(lead.draft?.candidate_data ?? null, lead.confirmed_data);
  return title.startsWith("未命名客户") ? null : title;
}

/** 这条记录的文字被核对时改过（EA-07 验收第 6 条，D2）。 */
function changedText(message: LeadMessage): boolean {
  return message.original_content !== undefined && message.original_content !== message.content;
}

function leadTimezone(lead: Lead, current: { id: string; timezone: string } | null | undefined) {
  return (
    lead.exhibition_timezone ?? (current?.id === lead.exhibition_id ? current.timezone : undefined)
  );
}

/** 删除确认面板标题用的名字：草稿或已确认资料里的联系人，没有时用公司；都没有返回 null。 */
function leadName(lead: { draft?: { candidate_data?: unknown } | null; confirmed_data?: unknown }) {
  for (const source of [lead.draft?.candidate_data, lead.confirmed_data]) {
    const data = (source ?? {}) as Record<string, unknown>;
    for (const key of ["contact_name", "company"]) {
      const value = data[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return null;
}

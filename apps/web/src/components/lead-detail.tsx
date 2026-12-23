"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ApiError, apiRequest } from "@/lib/api-client";
import {
  leadFields,
  type Draft,
  type Lead,
  type LeadFields,
  type LeadMessage,
  type Processing,
} from "@/lib/lead-fields";
import { markLeadDeleted } from "@/lib/lead-list";
import { leadTitle } from "@/lib/lead-title";
import { useAuth } from "./auth-provider";
import { RecordTitleLine } from "./leads/record-meta";
import { useShell } from "./shell/shell-provider";
import { AudioRecorder } from "./audio-recorder";
import {
  DeleteRecordSheet,
  type DeleteFailure,
  type DeletePhase,
} from "./leads/delete-record-sheet";
import { failureCause, isRejection, retryUnclearReason } from "@/lib/request-failure";
import { setFlashNotice } from "@/lib/flash-notice";
import { DeleteLeadSheet } from "./leads/delete-lead-sheet";
import { LeadMoreActions } from "./leads/lead-more-actions";
import { ProcessingBanner } from "./leads/processing-banner";
import { Button } from "./ui/button";
import { FloatingToast } from "./ui/floating-toast";
import { StatusChip } from "./ui/status-chip";

/**
 * 客户详情（核对确认页的重排归 EA-18）。登录检查由已登录外壳 (app) 负责，这里不再重复。
 * 同一路由切换账号也重建状态（key 带用户 id），旧用户的字段不会短暂显示给新用户。
 */
export function LeadDetail({ leadId }: { leadId: string }) {
  const { session } = useAuth();
  return <Editor key={`${session?.user.id}:${leadId}`} leadId={leadId} />;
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
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);
  const [text, setText] = useState("");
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
  const focusAfterRender = useRef<"review" | "source" | null>(null);
  const draftDirtyRef = useRef(false);
  const leadRef = useRef<Lead | null>(null);
  const failures = useRef(0);
  const messageId = useRef<string | null>(null);
  // 重新整理的提交编号绑定到客户（EA-22 修订）：没收到明确结果前重试复用同一个编号。
  const attemptId = useRef<string | null>(null);
  const alive = useRef(true);

  /**
   * 收下服务器的客户状态。表单有没保存的修改且草稿换了：不替换表单（保留旧草稿），
   * 记下新结果，由“放弃我的修改，载入新结果”载入。整理中 → 全部整理好：4 秒提示条。
   */
  const accept = useCallback((data: Lead) => {
    // 老版本服务器没有 processing 字段：按“全部整理好”处理，不让页面崩溃。
    data = { ...data, processing: data.processing ?? IDLE };
    if (data.messages.some((item) => item.client_message_id === messageId.current))
      messageId.current = null;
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
    if (draftDirtyRef.current && changed) {
      if (data.draft) setNewerLead(data);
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
    const heading = target === "review" ? reviewHeading.current : sourceHeading.current;
    if (!heading) return;
    focusAfterRender.current = null;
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
    setDraftDirty(false);
  }

  /** 放弃表单里没保存的修改，载入新的整理结果（不再确认，按钮上的字已说明后果）。 */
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

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!lead) return;
    setSaving(true);
    setError("");
    try {
      const key = messageId.current ?? crypto.randomUUID();
      messageId.current = key;
      // EA-05：服务器保存记录时就登记后台整理，这里不再调用整理接口、不等 AI。
      await apiRequest(`/conversations/${lead.conversation_id}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: text, client_message_id: key }),
      });
      messageId.current = null;
      setText("");
      await refresh().catch(() => undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : "原文没有保存，文字还在输入框里。");
    } finally {
      setSaving(false);
    }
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
        setRetryReason(err.message);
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
        setDeleteFailure({ kind: "rejected", message: err.message });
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
    setDeleteTarget(null);
    setDeleteFailure(null);
    setToast(`已删除第 ${target.sequence} 条记录`);
    focusAfterRender.current = "source";
    // 草稿可能已作废或要重建：表单里没保存的修改已经在确认面板里提醒过。
    if (target.delete_effect !== "none") markClean();
    void refresh().catch(() => undefined);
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

  const edited = !!lead?.draft && (lead.draft.revision > 1 || draftDirty);

  return (
    <div>
      {lead && <p className="eyebrow">{lead.exhibition_name} · 当前客户</p>}
      <h1 className="m-0 mt-1 mb-3 text-name font-bold [overflow-wrap:anywhere]">
        {lead ? (
          <TitleText
            text={leadTitle(
              lead.draft?.candidate_data,
              lead.confirmed_data,
              lead.first_captured_at,
              leadTimezone(lead, current),
            )}
          />
        ) : (
          "客户记录"
        )}
      </h1>
      {lead && (
        <ProcessingBanner
          key={`${lead.processing.state}:${lead.processing.count}`}
          processing={lead.processing}
          connectionLost={connectionLost}
          retryReason={retryReason}
          retrying={retrying}
          retryBlocked={draftDirty}
          onRetry={() => void retry()}
        />
      )}
      <FloatingToast text={toast} />
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      <button
        className="text-button"
        disabled={busy}
        onClick={() => {
          setError("");
          setReload((v) => v + 1);
        }}
      >
        重新加载记录
      </button>
      {!lead ? (
        <p>正在加载…</p>
      ) : (
        <>
          <div className="lead-columns">
            <section className="panel">
              <h2 ref={sourceHeading} tabIndex={-1} className="focus:outline-none">
                交流原文
              </h2>
              <AudioRecorder
                conversationId={lead.conversation_id}
                guide={lead.confirmed_data ? "customer_update" : "new_customer"}
                onMessageSaved={async () => {
                  await refresh();
                }}
                blocked={busy || draftDirty}
              />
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
                          timezone={leadTimezone(lead, current)}
                        />
                        <RecordStateChip state={message.processing_state} />
                      </div>
                      <pre className="source-text">{message.content}</pre>
                      {message.can_delete && (
                        <div className="flex justify-end">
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
                        </div>
                      )}
                    </article>
                  ))}
                </>
              ) : null}
              <form className="form-stack" onSubmit={submit}>
                <label>
                  {lead.messages.length ? "继续补充这位客户" : "刚才聊了什么？"}
                  <textarea
                    disabled={saving}
                    required
                    maxLength={12000}
                    rows={8}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="例如：John 来自法国，需要 500 个棉布袋，明天发送报价。"
                  />
                </label>
                <button className="button primary" disabled={saving || draftDirty || !text.trim()}>
                  {saving ? "正在保存…" : lead.messages.length ? "保存补充" : "保存原文"}
                </button>
                {draftDirty && (
                  <p className="fine-print">请先保存右侧正在编辑的草稿，再追加交流。</p>
                )}
                <p className="m-0 text-meta text-muted">保存后会在后台自动整理，不用等。</p>
              </form>
            </section>
            <section className="panel">
              <h2 ref={reviewHeading} tabIndex={-1} className="focus:outline-none">
                {lead.draft ? "核对整理结果" : lead.confirmed_data ? "已确认资料" : "等待整理结果"}
              </h2>
              {lead.draft ? (
                <>
                  {newerLead && (
                    <div className="mt-4 mb-4 text-body text-ink">
                      <p className="m-0">
                        <span className="font-semibold">有新的整理结果。</span>
                        你正在改的是旧的一份，保存不了。
                      </p>
                      <Button variant="secondary" className="mt-2" onClick={loadNewer}>
                        放弃我的修改，载入新结果
                      </Button>
                    </div>
                  )}
                  <DraftForm
                    key={`${lead.draft.id}:${lead.draft.revision}`}
                    draft={lead.draft}
                    confirmed={lead.confirmed_data}
                    processing={busy}
                    newerAvailable={!!newerLead}
                    onLoadNewer={loadNewer}
                    onConflict={async () => {
                      await refresh().catch(() => undefined);
                    }}
                    onDirty={() => {
                      draftDirtyRef.current = true;
                      setDraftDirty(true);
                    }}
                    onSaved={async () => {
                      markClean();
                      await refresh();
                    }}
                  />
                </>
              ) : lead.confirmed_data ? (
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
          </div>
          {/* EA-20 C17：删除客户在“更多操作”里，先确认（delete-lead-sheet.tsx）。 */}
          <LeadMoreActions
            canDelete={lead.can_delete !== false}
            onDelete={() => setDeleting(true)}
          />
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
              setFlashNotice(name ? `已删除 ${name}` : "已删除这位客户");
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
        </>
      )}
    </div>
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

function DraftForm({
  draft,
  confirmed,
  processing,
  newerAvailable,
  onLoadNewer,
  onConflict,
  onDirty,
  onSaved,
}: {
  draft: Draft;
  confirmed: LeadFields | null;
  processing: boolean;
  /** 已经有更新的整理结果（父组件轮询读到，表单有没保存的修改所以没替换）。 */
  newerAvailable: boolean;
  onLoadNewer: () => void;
  /** 保存/确认被 409 拒绝（草稿已作废）：让父组件重新读取，发现新结果。 */
  onConflict: () => Promise<void>;
  onDirty: () => void;
  onSaved: () => Promise<void>;
}) {
  const [fields, setFields] = useState<LeadFields>(draft.candidate_data);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 409 的原因（架构师 2026-12-23）：有更新的结果 / 有记录被删、正在重新整理。
  const [conflict, setConflict] = useState<"DRAFT_SUPERSEDED" | "RECORD_DELETED" | null>(null);
  async function save(confirm: boolean) {
    setBusy(true);
    setError("");
    setConflict(null);
    try {
      // 提交编号（EA-22）：存草稿和确认各一个；按编号查询的交互在 EA-20 接入（src/lib/submission.ts）。
      const saved = (await apiRequest(`/lead-drafts/${draft.id}`, {
        method: "PATCH",
        body: JSON.stringify({ request_id: crypto.randomUUID(), revision: draft.revision, fields }),
      })) as Draft;
      if (confirm)
        await apiRequest(`/lead-drafts/${draft.id}/confirm`, {
          method: "POST",
          body: JSON.stringify({
            request_id: crypto.randomUUID(),
            revision: saved.revision,
            base_version: saved.base_version,
          }),
        });
      await onSaved();
    } catch (err) {
      const reason = err instanceof ApiError ? err.details?.reason : undefined;
      if (reason === "DRAFT_SUPERSEDED" || reason === "RECORD_DELETED") {
        setConflict(reason);
        await onConflict();
      } else {
        setError(err instanceof Error ? err.message : "保存失败。输入仍保留，请核对最新记录。");
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="form-stack"
      // 上方有“有新的整理结果”那一行时，按钮下面到第一行说明 16px（Designer 复核第 6 处）。
      style={newerAvailable ? { marginTop: 0 } : undefined}
      onSubmit={(e) => {
        e.preventDefault();
        void save(true);
      }}
    >
      <p className="fine-print" style={newerAvailable ? { marginTop: 0 } : undefined}>
        AI 可能理解有误，请对照原文。空白表示未知；确认后才加入导出。
      </p>
      {confirmed && (
        <div className="change-review" aria-label="变更对照">
          <h3>相对已确认资料的变更</h3>
          <ul>
            {leadFields
              .filter(([field]) => (confirmed[field] || null) !== (fields[field] || null))
              .map(([field, label]) => (
                <li key={field}>
                  <strong>{label}</strong>：{confirmed[field] || "未提供"} →{" "}
                  {fields[field] || "清空"}
                </li>
              ))}
          </ul>
          {leadFields.every(
            ([field]) => (confirmed[field] || null) === (fields[field] || null),
          ) && <p>没有字段变更。</p>}
        </div>
      )}
      <div className="lead-fields">
        {leadFields.map(([field, label]) => (
          <label key={field}>
            {label}
            <input
              disabled={busy || processing}
              type={field === "follow_up_date" ? "date" : "text"}
              maxLength={2000}
              value={fields[field] || ""}
              onChange={(e) => {
                setFields({ ...fields, [field]: e.target.value || null });
                onDirty();
              }}
            />
          </label>
        ))}
      </div>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {conflict && (
        // 保存按钮上方、表单现有的出错位置：用户这时在表单底部，看不到表单顶部。
        <div role="alert" className="text-meta text-alert-ink">
          {conflict === "RECORD_DELETED" && !newerAvailable ? (
            <p className="m-0">这次没有保存。有记录被删除，资料正在重新整理。</p>
          ) : (
            <>
              <p className="m-0">这次没有保存。有新的整理结果，你正在改的是旧的一份。</p>
              <Button variant="secondary" className="mt-2" onClick={onLoadNewer}>
                放弃我的修改，载入新结果
              </Button>
            </>
          )}
        </div>
      )}
      <div className="lead-actions">
        <button className="button primary" disabled={busy || processing}>
          确认保存
        </button>
        <button
          className="button secondary"
          type="button"
          disabled={busy || processing}
          onClick={() => void save(false)}
        >
          仅保存草稿
        </button>
      </div>
    </form>
  );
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

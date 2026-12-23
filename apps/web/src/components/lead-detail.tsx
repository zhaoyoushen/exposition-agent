"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest } from "@/lib/api-client";
import {
  leadFields,
  runMessage,
  type Draft,
  type Lead,
  type LeadFields,
  type Run,
} from "@/lib/lead-fields";
import { leadTitle } from "@/lib/lead-title";
import { useAuth } from "./auth-provider";
import { RecordTitleLine } from "./leads/record-meta";
import { useShell } from "./shell/shell-provider";
import { AudioRecorder } from "./audio-recorder";

/**
 * 客户详情（核对确认页的重排归 EA-18）。登录检查由已登录外壳 (app) 负责，这里不再重复。
 * 同一路由切换账号也重建状态（key 带用户 id），旧用户的字段不会短暂显示给新用户。
 */
export function LeadDetail({ leadId }: { leadId: string }) {
  const { session } = useAuth();
  return <Editor key={`${session?.user.id}:${leadId}`} leadId={leadId} />;
}

function Editor({ leadId }: { leadId: string }) {
  const router = useRouter();
  const { status: shellStatus, current, switchExhibition } = useShell();
  const [lead, setLead] = useState<Lead | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [text, setText] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [draftDirty, setDraftDirty] = useState(false);
  const draftDirtyRef = useRef(false);
  const messageId = useRef<string | null>(null);
  // 整理的提交编号绑定到记录：同一条记录的重试复用，换了记录就用新编号（EA-22）。
  const attemptId = useRef<{ messageId: string; key: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    let active = true;
    apiRequest(`/leads/${leadId}`)
      .then((data) => {
        if (active) {
          const restored = data as Lead;
          if (restored.messages.some((item) => item.client_message_id === messageId.current))
            messageId.current = null;
          setLead(restored);
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
      alive.current = false;
    };
  }, [leadId, reload]);

  // 直接打开客户链接时，当前展会跟着这位客户走：返回“客户”列表看到的是同一个展会。
  const leadExhibitionId = lead?.exhibition_id;
  useEffect(() => {
    if (shellStatus === "ready" && leadExhibitionId && current?.id !== leadExhibitionId)
      void switchExhibition(leadExhibitionId);
  }, [shellStatus, leadExhibitionId, current?.id, switchExhibition]);

  async function refresh() {
    const data = (await apiRequest(`/leads/${leadId}`)) as Lead;
    if (data.messages.some((item) => item.client_message_id === messageId.current))
      messageId.current = null;
    if (alive.current) setLead(data);
  }

  async function processAfterAudio(messageId: string) {
    // 录音文字已经由子组件单独提交；这里复用文字入口的整理用例，不再提交一份原文。
    // 与 .NET 的提交后异步调用相似：AI 失败不能回滚已保存的消息。
    const data = (await apiRequest(`/leads/${leadId}`)) as Lead;
    if (!alive.current) return;
    // 保存转写期间用户可能开始编辑草稿，不能让晚到的刷新覆盖本页输入。
    if (draftDirtyRef.current) {
      setNotice("转写文字已保存。请先保存当前草稿，再刷新查看新消息。");
      throw new Error("草稿正在编辑，暂不自动整理。");
    }
    setLead(data);
    setBusy(true);
    setNotice("转写文字已保存，正在自动整理…");
    setError("");
    try {
      const run = await process(messageId);
      if (run.status !== "succeeded") throw new Error(runMessage(run));
      setNotice("");
    } catch (err) {
      await refresh().catch(() => undefined);
      setError(err instanceof Error ? err.message : "自动整理失败，原文已保存。");
      setNotice("");
      throw err;
    } finally {
      setBusy(false);
    }
  }

  async function process(id: string): Promise<Run> {
    const key = attemptId.current?.messageId === id ? attemptId.current.key : crypto.randomUUID();
    attemptId.current = { messageId: id, key };
    const run = (await apiRequest(
      `/messages/${id}/process`,
      { method: "POST", body: JSON.stringify({ attempt_id: key }) },
      { timeoutMs: 90000 },
    )) as Run;
    attemptId.current = null; // 明确收到结果后才允许下一次显式尝试使用新标识。
    await refresh();
    return run;
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!lead) return;
    setBusy(true);
    setError("");
    setNotice("正在保存原文…");
    try {
      const key = messageId.current ?? crypto.randomUUID();
      messageId.current = key;
      const message = (await apiRequest(`/conversations/${lead.conversation_id}/messages`, {
        method: "POST",
        body: JSON.stringify({ content: text, client_message_id: key }),
      })) as { id: string };
      messageId.current = null;
      attemptId.current = null;
      setText("");
      setNotice("原文已保存，正在整理…");
      await refresh();
      await process(message.id);
      setNotice("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败。");
      setNotice("");
    } finally {
      setBusy(false);
    }
  }

  async function retry() {
    if (!lead?.messages.length) return;
    setBusy(true);
    setError("");
    try {
      await process(lead.messages[lead.messages.length - 1].id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "处理失败，请刷新查看已保存的状态。");
    } finally {
      setBusy(false);
    }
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
      )) as { items: Lead["messages"]; next_before: number | null };
      setLead({
        ...lead,
        messages: [...page.items, ...lead.messages],
        older_messages_before: page.next_before,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "历史加载失败。");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!lead) return;
    setBusy(true);
    setError("");
    try {
      await apiRequest(`/leads/${lead.id}`, { method: "DELETE" });
      router.replace("/leads");
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败。");
      setBusy(false);
    }
  }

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
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {notice}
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
              <h2>交流原文</h2>
              <AudioRecorder
                conversationId={lead.conversation_id}
                guide={lead.confirmed_data ? "customer_update" : "new_customer"}
                onMessageSaved={processAfterAudio}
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
                      <RecordTitleLine
                        sequence={message.sequence}
                        name={message.created_by_name}
                        capturedAt={message.captured_at ?? message.recorded_at}
                        corrected={message.captured_at_corrected}
                        timezone={leadTimezone(lead, current)}
                      />
                      <pre className="source-text">{message.content}</pre>
                    </article>
                  ))}
                  <p className="fine-print">原文已保存，刷新或重新登录后仍可查看。</p>
                  {lead.runs[0]?.status !== "succeeded" && (
                    <>
                      <p role="status" className="notice">
                        {runMessage(lead.runs[0])}
                      </p>
                      {draftDirty && (
                        <p className="fine-print">请先保存正在编辑的草稿，再重试整理。</p>
                      )}
                      <button
                        className="button primary"
                        disabled={busy || draftDirty}
                        onClick={retry}
                      >
                        {busy ? "正在整理…" : "整理 / 重试"}
                      </button>
                    </>
                  )}
                </>
              ) : null}
              {(!lead.messages.length || lead.runs[0]?.status === "succeeded") && (
                <form className="form-stack" onSubmit={submit}>
                  <label>
                    {lead.messages.length ? "继续补充这位客户" : "刚才聊了什么？"}
                    <textarea
                      disabled={busy}
                      required
                      maxLength={12000}
                      rows={8}
                      value={text}
                      onChange={(e) => setText(e.target.value)}
                      placeholder="例如：John 来自法国，需要 500 个棉布袋，明天发送报价。"
                    />
                  </label>
                  <button className="button primary" disabled={busy || draftDirty || !text.trim()}>
                    {busy
                      ? "保存和整理中…"
                      : lead.messages.length
                        ? "保存补充并整理"
                        : "保存原文并整理"}
                  </button>
                  {draftDirty && (
                    <p className="fine-print">请先保存右侧正在编辑的草稿，再追加交流。</p>
                  )}
                  <p className="fine-print">先保存原文，再进行 AI 整理。请勿关闭尚未保存的页面。</p>
                </form>
              )}
            </section>
            <section className="panel">
              <h2>
                {lead.draft ? "核对整理结果" : lead.confirmed_data ? "已确认资料" : "等待整理结果"}
              </h2>
              {lead.draft ? (
                <DraftForm
                  key={`${lead.draft.id}:${lead.draft.revision}`}
                  draft={lead.draft}
                  confirmed={lead.confirmed_data}
                  processing={busy}
                  onDirty={() => {
                    draftDirtyRef.current = true;
                    setDraftDirty(true);
                  }}
                  onSaved={async () => {
                    await refresh();
                    setDraftDirty(false);
                    draftDirtyRef.current = false;
                  }}
                />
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
          <div className="lead-actions">
            {!deleting ? (
              <button className="text-button" disabled={busy} onClick={() => setDeleting(true)}>
                删除客户
              </button>
            ) : (
              <>
                <p>删除这位客户及其原文、草稿和处理记录？</p>
                <button className="button secondary" disabled={busy} onClick={remove}>
                  确定删除
                </button>
                <button className="text-button" onClick={() => setDeleting(false)}>
                  取消
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function DraftForm({
  draft,
  confirmed,
  processing,
  onDirty,
  onSaved,
}: {
  draft: Draft;
  confirmed: LeadFields | null;
  processing: boolean;
  onDirty: () => void;
  onSaved: () => Promise<void>;
}) {
  const [fields, setFields] = useState<LeadFields>(draft.candidate_data);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(confirm: boolean) {
    setBusy(true);
    setError("");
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
      setError(err instanceof Error ? err.message : "保存失败。输入仍保留，请核对最新记录。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="form-stack"
      onSubmit={(e) => {
        e.preventDefault();
        void save(true);
      }}
    >
      <p className="fine-print">AI 可能理解有误，请对照原文。空白表示未知；确认后才加入导出。</p>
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

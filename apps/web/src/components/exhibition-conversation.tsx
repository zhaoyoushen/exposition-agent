"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest } from "@/lib/api-client";
import type { Lead } from "@/lib/lead-fields";
import { AudioRecorder } from "./audio-recorder";
import { ImageRecognizer } from "./image-recognizer";

type Entry = {
  id: string;
  sequence: number;
  content: string;
  recorded_at: string;
  resolution: "needs_selection" | "note" | "customer";
  routed_lead_id: string | null;
};
type Conversation = { id: string; messages: Entry[] };
type Customers = { items: Lead[]; next_offset: number | null };

/** 公共录入先落库，再显式选择客户。笔记只留在展会，不混入客户模型上下文。 */
export function ExhibitionConversation({ exhibitionId }: { exhibitionId: string }) {
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [customers, setCustomers] = useState<Customers>({ items: [], next_offset: null });
  const [before, setBefore] = useState<number | null>(null);
  const [content, setContent] = useState("");
  const [messageKey, setMessageKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [recognizing, setRecognizing] = useState(false);
  const [error, setError] = useState("");
  function accept(data: Conversation) {
    setConversation(data);
    const first = data.messages[0]?.sequence;
    setBefore(first && first > 1 ? first : null);
  }
  useEffect(() => {
    let active = true;
    Promise.all([
      apiRequest(`/exhibitions/${exhibitionId}/conversation`),
      apiRequest(`/exhibitions/${exhibitionId}/leads?limit=100`),
    ])
      .then(([history, leads]) => {
        if (active) {
          accept(history as Conversation);
          setCustomers(leads as Customers);
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [exhibitionId]);
  async function refresh() {
    const [history, leads] = await Promise.all([
      apiRequest(`/exhibitions/${exhibitionId}/conversation`),
      apiRequest(`/exhibitions/${exhibitionId}/leads?limit=100`),
    ]);
    accept(history as Conversation);
    setCustomers(leads as Customers);
  }
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    if (!conversation) return;
    const key = messageKey ?? crypto.randomUUID();
    setMessageKey(key); // 未收到响应时复用标识，不重复落库。
    await apiRequest(`/conversations/${conversation.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ client_message_id: key, content }),
    });
    setContent("");
    setMessageKey(null);
    await refresh();
  }
  async function older() {
    if (!conversation || before === null) return;
    const page = (await apiRequest(
      `/conversations/${conversation.id}/messages?before=${before}`,
    )) as {
      items: Entry[];
      next_before: number | null;
    };
    setConversation({ ...conversation, messages: [...page.items, ...conversation.messages] });
    setBefore(page.next_before);
  }
  async function moreCustomers() {
    const page = (await apiRequest(
      `/exhibitions/${exhibitionId}/leads?limit=100&offset=${customers.next_offset}`,
    )) as Customers;
    setCustomers({ items: [...customers.items, ...page.items], next_offset: page.next_offset });
  }
  return (
    <section className="panel lead-list-panel" aria-label="展会公共记录">
      <h2>展会随手记</h2>
      {conversation && (
        <AudioRecorder
          key={conversation.id}
          conversationId={conversation.id}
          guide="exhibition"
          onMessageSaved={refresh}
          blocked={busy || recognizing}
        />
      )}
      <p className="fine-print">
        先保存刚才的交流，再选择新客户、已有客户或仅留作展会笔记。笔记不会自动写入客户资料。
      </p>
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
      <button className="text-button" disabled={busy} onClick={() => perform(refresh)}>
        刷新公共记录
      </button>
      {before !== null && (
        <button className="text-button" disabled={busy} onClick={() => perform(older)}>
          加载更早的公共记录
        </button>
      )}
      {conversation?.messages.map((entry) => (
        <PublicEntry
          key={entry.id}
          entry={entry}
          customers={customers.items}
          disabled={busy}
          onResolved={refresh}
        />
      ))}
      {customers.next_offset !== null && (
        <button className="text-button" disabled={busy} onClick={() => perform(moreCustomers)}>
          加载更多可选客户
        </button>
      )}
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void perform(save);
        }}
      >
        {conversation && (
          <ImageRecognizer
            conversationId={conversation.id}
            blocked={busy}
            onBusyChange={setRecognizing}
            onRecognized={(recognized) => {
              setContent((current) => current.trim() ? `${current.trim()}\n${recognized}` : recognized);
              setMessageKey(null);
            }}
            saveTarget="展会随手记"
          />
        )}
        <label>
          展会交流原文
          <textarea
            required
            maxLength={12000}
            value={content}
            disabled={busy || recognizing}
            onChange={(event) => {
              setContent(event.target.value);
              setMessageKey(null);
            }}
            placeholder="例如：他把数量改成了 800 个，先记下来，稍后选择对应客户。"
          />
        </label>
        <button className="button primary" disabled={busy || recognizing || !conversation || !content.trim()}>
          保存到展会记录
        </button>
      </form>
    </section>
  );
}

function PublicEntry({
  entry,
  customers,
  disabled,
  onResolved,
}: {
  entry: Entry;
  customers: Lead[];
  disabled: boolean;
  onResolved: () => Promise<void>;
}) {
  const router = useRouter();
  const [selection, setSelection] = useState("");
  const [newId, setNewId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  async function resolve() {
    setBusy(true);
    setError("");
    const target = selection === "note" || selection === "new" ? selection : "existing";
    const leadId = target === "new" ? (newId ?? crypto.randomUUID()) : selection;
    if (target === "new") setNewId(leadId);
    try {
      const result = (await apiRequest(`/messages/${entry.id}/resolve`, {
        method: "POST",
        body: JSON.stringify({ target, lead_id: target === "note" ? null : leadId }),
      })) as Entry;
      if (result.routed_lead_id) router.push(`/leads/${result.routed_lead_id}`);
      else await onResolved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "分配失败，原文仍保留。");
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    setError("");
    try {
      await apiRequest(`/public-messages/${entry.id}`, { method: "DELETE" });
      try {
        await onResolved();
      } catch {
        setError("记录已删除；列表刷新失败，请刷新页面。");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败，原记录仍保留。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <article className="history-message public-entry">
      <p className="fine-print">
        第 {entry.sequence} 条 · {new Date(entry.recorded_at).toLocaleString()}
      </p>
      <p className="source-text">{entry.content}</p>
      {entry.resolution === "needs_selection" ? (
        <div className="form-stack">
          <p className="fine-print">已保存，请选择这条记录的去向。</p>
          <label>
            第 {entry.sequence} 条记录归属
            <select
              value={selection}
              disabled={busy || disabled}
              onChange={(event) => setSelection(event.target.value)}
            >
              <option value="">请选择</option>
              <option value="new">创建新客户</option>
              <option value="note">仅留作展会笔记</option>
              {customers.map((lead) => (
                <option key={lead.id} value={lead.id}>
                  {lead.confirmed_data?.contact_name ||
                    lead.confirmed_data?.company ||
                    "未确认客户"}{" "}
                  · {lead.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          <button
            className="button secondary"
            disabled={!selection || busy || disabled}
            onClick={resolve}
          >
            确认记录归属
          </button>
        </div>
      ) : entry.resolution === "note" ? (
        <p className="fine-print">已保留为展会笔记</p>
      ) : entry.routed_lead_id ? (
        <Link href={`/leads/${entry.routed_lead_id}`}>查看客户并整理 →</Link>
      ) : (
        <p className="fine-print">原目标客户已删除，展会原文仍保留。</p>
      )}
      {confirmDelete ? (
        <div className="lead-actions">
          <p>
            删除这条展会记录？{entry.resolution === "customer" && "已分配到客户的副本仍会保留。"}
          </p>
          <button className="button secondary" disabled={busy || disabled} onClick={remove}>
            确认删除记录
          </button>
          <button className="text-button" disabled={busy} onClick={() => setConfirmDelete(false)}>
            取消删除
          </button>
        </div>
      ) : (
        <button
          className="text-button"
          disabled={busy || disabled}
          onClick={() => setConfirmDelete(true)}
        >
          删除这条记录
        </button>
      )}
      {error && (
        <p className="error-message" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

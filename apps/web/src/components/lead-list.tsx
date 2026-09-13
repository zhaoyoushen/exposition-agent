"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest } from "@/lib/api-client";
import type { Lead } from "@/lib/lead-fields";

/** 只读取当前展会的客户；父组件用用户/展会 key 隔离账户切换时的界面状态。 */
export function LeadList({ exhibitionId }: { exhibitionId: string }) {
  const router = useRouter();
  const [items, setItems] = useState<Lead[]>([]);
  const [offset, setOffset] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [createKey, setCreateKey] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    apiRequest(`/exhibitions/${exhibitionId}/leads`)
      .then((value) => {
        if (!active) return;
        const data = value as { items: Lead[]; next_offset: number | null };
        setItems(data.items);
        setOffset(data.next_offset);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [exhibitionId]);

  async function create() {
    setBusy(true);
    setError("");
    const id = createKey ?? crypto.randomUUID();
    setCreateKey(id); // 网络失败后继续复用，避免重复创建空客户。
    try {
      const lead = (await apiRequest(`/exhibitions/${exhibitionId}/leads`, {
        method: "POST",
        body: JSON.stringify({ client_lead_id: id }),
      })) as Lead;
      router.push(`/leads/${lead.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "创建失败。");
    } finally {
      setBusy(false);
    }
  }

  async function more() {
    if (offset === null) return;
    setBusy(true);
    try {
      const data = (await apiRequest(`/exhibitions/${exhibitionId}/leads?offset=${offset}`)) as {
        items: Lead[];
        next_offset: number | null;
      };
      setItems((old) => [...old, ...data.items]);
      setOffset(data.next_offset);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败。");
    } finally {
      setBusy(false);
    }
  }

  async function download() {
    setBusy(true);
    setError("");
    try {
      const blob = (await apiRequest(
        `/exhibitions/${exhibitionId}/export.xlsx`,
        {},
        { blob: true, timeoutMs: 30000 },
      )) as Blob;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "confirmed-leads.xlsx";
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "下载失败。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel lead-list-panel" aria-label="客户记录">
      <h2>客户记录</h2>
      <div className="lead-actions">
        <button className="button primary" disabled={busy} onClick={create}>
          新建客户
        </button>
        <button className="button secondary" disabled={busy} onClick={download}>
          导出已确认客户
        </button>
      </div>
      <p className="fine-print">
        只有人工确认后的信息进入 Excel。没有确认记录时下载的文件仅含列标题。
      </p>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {!items.length && <p>还没有客户记录，从刚才的一段交流开始。</p>}
      <ul className="exhibition-list">
        {items.map((lead) => (
          <li key={lead.id}>
            <Link href={`/leads/${lead.id}`}>
              <strong>
                {lead.confirmed_data?.contact_name || lead.confirmed_data?.company || "新客户"}
              </strong>
              <span>
                {lead.confirmed_data ? "已确认" : "待确认"}
                {lead.has_draft ? " · 有待确认草稿" : ""}
              </span>
            </Link>
          </li>
        ))}
      </ul>
      {offset !== null && (
        <button className="text-button" disabled={busy} onClick={more}>
          加载更多客户
        </button>
      )}
    </section>
  );
}

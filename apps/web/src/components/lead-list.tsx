"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { apiRequest } from "@/lib/api-client";
import type { Lead } from "@/lib/lead-fields";
import { LeadProcessingTag, useLeadProcessingPoll } from "./leads/lead-processing-tag";
import { RecorderLine } from "./leads/record-meta";

type LeadPage = { items: Lead[]; next_offset: number | null; exhibition_timezone?: string };

/** 只读取当前展会的客户；父组件用用户/展会 key 隔离账户切换时的界面状态。 */
export function LeadList({ exhibitionId }: { exhibitionId: string }) {
  const router = useRouter();
  const [items, setItems] = useState<Lead[]>([]);
  const [offset, setOffset] = useState<number | null>(null);
  const [timezone, setTimezone] = useState<string | undefined>(undefined);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [createKey, setCreateKey] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    apiRequest(`/exhibitions/${exhibitionId}/leads`)
      .then((value) => {
        if (!active) return;
        const data = value as LeadPage;
        setItems(data.items);
        setOffset(data.next_offset);
        setTimezone(data.exhibition_timezone);
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [exhibitionId]);

  // EA-05+06：有“整理中”的客户时轮询汇总状态（只改状态，不重排、不动滚动位置）。
  const updateStates = useCallback((states: Map<string, Lead["processing_state"]>) => {
    setItems((old) =>
      old.map((item) =>
        states.has(item.id) ? { ...item, processing_state: states.get(item.id) } : item,
      ),
    );
  }, []);
  useLeadProcessingPoll(exhibitionId, items, updateStates);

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
      const data = (await apiRequest(
        `/exhibitions/${exhibitionId}/leads?offset=${offset}`,
      )) as LeadPage;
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

  async function remove(lead: Lead) {
    setBusy(true);
    setError("");
    try {
      await apiRequest(`/leads/${lead.id}`, { method: "DELETE" });
      setItems((old) => old.filter((item) => item.id !== lead.id));
      // 列表按 offset 分页；删除已加载行后，下一页起点也要前移。
      setOffset((old) => (old === null ? null : Math.max(0, old - 1)));
      setDeleteId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败，客户记录仍保留。");
    } finally {
      setBusy(false);
    }
  }

  const selectedLead = items.find((lead) => lead.id === deleteId);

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
      {!items.length && <p>还没有客户记录，可以新建客户开始记录。</p>}
      {!!items.length && (
        <table className="lead-record-table">
          <thead>
            <tr>
              <th scope="col">公司</th>
              <th scope="col">国家</th>
              <th scope="col">联系人</th>
              <th scope="col" className="lead-record-extra">
                产品或需求
              </th>
              <th scope="col" className="lead-record-extra">
                状态
              </th>
              <th scope="col">操作</th>
            </tr>
          </thead>
          <tbody className="lead-record-list">
            {items.map((lead) => (
              <Fragment key={lead.id}>
                <tr className="lead-main">
                  <td>
                    <span
                      className="lead-record-text"
                      title={lead.confirmed_data?.company || "公司未填写"}
                    >
                      {lead.confirmed_data?.company || "公司未填写"}
                    </span>
                  </td>
                  <td>
                    <span
                      className="lead-record-text"
                      title={lead.confirmed_data?.country || "未填写"}
                    >
                      {lead.confirmed_data?.country || "—"}
                    </span>
                  </td>
                  <td>
                    <span
                      className="lead-record-text"
                      title={lead.confirmed_data?.contact_name || "未填写"}
                    >
                      {lead.confirmed_data?.contact_name || "—"}
                    </span>
                  </td>
                  <td className="lead-record-extra">
                    <span
                      className="lead-record-text"
                      title={
                        lead.confirmed_data?.product ||
                        lead.confirmed_data?.requirements ||
                        "未填写"
                      }
                    >
                      {lead.confirmed_data?.product || lead.confirmed_data?.requirements || "—"}
                    </span>
                  </td>
                  <td className="lead-record-extra">
                    {lead.has_draft ? "草稿待确认" : lead.confirmed_data ? "已确认" : "待确认"}
                  </td>
                  <td>
                    <div className="lead-record-actions">
                      <Link
                        href={`/leads/${lead.id}`}
                        aria-label={`查看并编辑 ${lead.confirmed_data?.company || lead.confirmed_data?.contact_name || "未命名客户"}`}
                      >
                        查看
                      </Link>
                      <button
                        className="text-button"
                        disabled={busy}
                        onClick={() => setDeleteId(lead.id)}
                      >
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
                {/* EA-02b：录入人 · 记录时间（所有宽度都显示；分隔线只画在这一行下面，样稿 18）。
                    EA-05+06：这一行右端放整理状态标签；一行只放一个标签（样稿 19-09）。 */}
                <tr className="lead-rec">
                  <td colSpan={6}>
                    <RecorderLine
                      name={lead.recorder_name ?? ""}
                      capturedAt={lead.first_captured_at}
                      corrected={lead.first_captured_at_corrected}
                      timezone={timezone}
                      status={
                        lead.processing_state && lead.processing_state !== "idle" ? (
                          <LeadProcessingTag state={lead.processing_state} />
                        ) : null
                      }
                    />
                  </td>
                </tr>
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
      {selectedLead && (
        <div className="lead-delete-confirm">
          <p>
            删除“
            {selectedLead.confirmed_data?.company ||
              selectedLead.confirmed_data?.contact_name ||
              "未命名客户"}
            ”及其原文、草稿和处理记录？此操作无法撤销。
          </p>
          <div className="lead-actions">
            <button
              className="button secondary"
              disabled={busy}
              onClick={() => remove(selectedLead)}
            >
              确定删除
            </button>
            <button className="text-button" disabled={busy} onClick={() => setDeleteId(null)}>
              取消
            </button>
          </div>
        </div>
      )}
      {offset !== null && (
        <button className="text-button" disabled={busy} onClick={more}>
          加载更多客户
        </button>
      )}
    </section>
  );
}

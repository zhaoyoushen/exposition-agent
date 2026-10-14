"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { apiRequest } from "@/lib/api-client";
import type { Lead } from "@/lib/lead-fields";

const PAGE_SIZE = 20;
type LeadPage = { items: Lead[]; total: number };

/** 只读取当前展会的客户；父组件用用户/展会 key 隔离账户切换时的界面状态。 */
export function LeadList({ exhibitionId }: { exhibitionId: string }) {
  const [items, setItems] = useState<Lead[]>([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({
      offset: String((page - 1) * PAGE_SIZE),
      limit: String(PAGE_SIZE),
    });
    if (query) params.set("q", query);
    apiRequest(`/exhibitions/${exhibitionId}/leads?${params}`)
      .then((value) => {
        if (!active) return;
        const data = value as LeadPage;
        if (page > 1 && data.total <= (page - 1) * PAGE_SIZE) {
          setPage(Math.max(1, Math.ceil(data.total / PAGE_SIZE)));
          return;
        }
        setItems(data.items);
        setTotal(data.total);
      })
      .catch((err) => {
        if (active) setError(err.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [exhibitionId, page, query, revision]);

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nextQuery = searchInput.trim();
    if (page === 1 && query === nextQuery) return;
    setLoading(true);
    setError("");
    setPage(1);
    setQuery(nextQuery);
  }

  function changePage(nextPage: number) {
    setLoading(true);
    setError("");
    setPage(nextPage);
  }

  function clearSearch() {
    setSearchInput("");
    setLoading(true);
    setError("");
    setQuery("");
    setPage(1);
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
      setDeleteId(null);
      setLoading(true);
      if (page > 1 && items.length === 1) setPage(page - 1);
      else setRevision((old) => old + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败，客户记录仍保留。");
    } finally {
      setBusy(false);
    }
  }

  const selectedLead = items.find((lead) => lead.id === deleteId);
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const firstPageButton = Math.max(1, Math.min(page - 2, pageCount - 4));
  const pageButtons = Array.from(
    { length: Math.min(5, pageCount) },
    (_, index) => firstPageButton + index,
  );

  return (
    <section className="panel lead-list-panel" aria-label="客户记录">
      <h2>客户记录</h2>
      <div className="lead-actions">
        <Link className="button primary" href={`/exhibitions/${exhibitionId}/leads/new`}>
          新建客户
        </Link>
        <button className="button secondary" disabled={busy} onClick={download}>
          导出已确认客户
        </button>
      </div>
      <p className="fine-print">
        只有人工确认后的信息进入 Excel。没有确认记录时下载的文件仅含列标题。
      </p>
      <form className="lead-search" onSubmit={search} role="search">
        <label htmlFor="lead-search-input">搜索客户</label>
        <input
          id="lead-search-input"
          value={searchInput}
          maxLength={100}
          placeholder="公司、国家、联系人、产品或需求"
          onChange={(event) => setSearchInput(event.target.value)}
        />
        <button className="button secondary" type="submit">
          搜索
        </button>
        {query && (
          <button
            className="text-button"
            type="button"
            onClick={clearSearch}
          >
            清除搜索
          </button>
        )}
      </form>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {!loading && !error && !items.length && (
        <p>{query ? "没有匹配的客户记录。" : "还没有客户记录，可以新建客户开始记录。"}</p>
      )}
      {loading && <p role="status">正在加载客户记录…</p>}
      {!loading && !!items.length && (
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
              <tr key={lead.id}>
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
                      lead.confirmed_data?.product || lead.confirmed_data?.requirements || "未填写"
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
      {!loading && !error && total > 0 && (
        <nav className="lead-pagination" aria-label="客户记录分页">
          <span>
            共 {total} 条，第 {page} / {pageCount} 页
          </span>
          <button
            className="text-button"
            disabled={busy || page === 1}
            onClick={() => changePage(page - 1)}
          >
            上一页
          </button>
          {pageButtons.map((number) => (
            <button
              key={number}
              className="text-button"
              aria-label={`第 ${number} 页`}
              aria-current={number === page ? "page" : undefined}
              disabled={busy || number === page}
                onClick={() => changePage(number)}
            >
              {number}
            </button>
          ))}
          <button
            className="text-button"
            disabled={busy || page === pageCount}
            onClick={() => changePage(page + 1)}
          >
            下一页
          </button>
        </nav>
      )}
    </section>
  );
}

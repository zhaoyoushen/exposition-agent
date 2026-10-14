"use client";

import { useEffect, useRef, useState } from "react";
import { apiRequest } from "@/lib/api-client";

type Research = {
  id: string;
  company: string;
  country: string | null;
  status: "running" | "succeeded" | "no_evidence" | "failed";
  summary: string | null;
  sources: { index: number; title: string; url: string }[];
  searched_at: string;
};

/** 手动触发公开网页调查；结果单独展示，不会修改客户已确认资料。 */
export function CompanyResearch({ leadId, company }: { leadId: string; company: string | null }) {
  const [result, setResult] = useState<Research | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const requestId = useRef<string | null>(null);
  useEffect(() => {
    let active = true;
    apiRequest(`/leads/${leadId}/company-research`)
      .then((data) => { if (active) setResult(data as Research | null); })
      .catch((err) => { if (active) setError(err.message); });
    return () => { active = false; };
  }, [leadId]);

  async function start() {
    if (!company || busy) return;
    setBusy(true);
    setError("");
    const id = requestId.current ?? crypto.randomUUID();
    requestId.current = id;
    try {
      const data = await apiRequest(
        `/leads/${leadId}/company-research`,
        { method: "POST", body: JSON.stringify({ request_id: id }) },
        { timeoutMs: 60000 },
      ) as Research;
      setResult(data);
      requestId.current = null;
    } catch (err) {
      setError(err instanceof Error ? err.message : "公司调查暂不可用。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel" aria-label="公司公开信息调查">
      <h2>公司公开信息调查</h2>
      <p className="fine-print">仅使用已确认的公司名称和国家联网查找；同名公司需核对官网与所在国家。公开网页和 AI 摘要可能有误，调查结果不会覆盖客户资料。</p>
      <button className="button secondary" disabled={!company || busy} onClick={start}>
        {busy ? "正在查询…" : result ? "重新调查" : "调查公司公开信息"}
      </button>
      {!company && <p>请先确认客户公司名称。</p>}
      {error && <p role="alert" className="error-message">{error}</p>}
      {result && <div aria-live="polite">
        <p className="fine-print">查询对象：{result.company}{result.country ? ` · ${result.country}` : ""} · {new Date(result.searched_at).toLocaleString()}</p>
        {result.status === "running" && <p>查询仍在进行，请稍后刷新页面。</p>}
        {result.status === "failed" && <p>查询失败，可重新调查。客户资料未受影响。</p>}
        {result.status === "no_evidence" && <p>没有找到足以形成带来源摘要的证据，请自行核对公司身份。</p>}
        {result.status === "succeeded" && <>
          <pre className="source-text">{result.summary}</pre>
          <h3>公开来源</h3>
          <ul>{result.sources.map((source) => <li key={source.index}>
            [{source.index}] <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a>
          </li>)}</ul>
          <p className="fine-print">请打开来源核对具体公司、日期和事实。搜索结果不等于官方认证。</p>
        </>}
      </div>}
    </section>
  );
}

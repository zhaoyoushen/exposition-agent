"use client";

import { useEffect, useRef, useState } from "react";
import { apiRequest } from "@/lib/api-client";

type Research = {
  id: string;
  company: string;
  country: string | null;
  status: "running" | "succeeded" | "no_evidence" | "failed";
  summary: string | null;
  sources: {
    index: number;
    title: string;
    url: string;
    page_status?: "not_opened" | "name_found" | "name_not_found";
    excerpt?: string | null;
    body?: string | null;
  }[];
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
        { timeoutMs: 85000 },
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
      <p className="fine-print">系统搜索公司名称，尝试读取候选网页，再由 DeepSeek 整理证据。结果是待核对线索；请用国家、官网和名片判断是否为同一家公司。调查不会覆盖客户资料。</p>
      <button className="button secondary" disabled={!company || busy} onClick={start}>
        {busy ? "正在查询…" : result ? "重新调查" : "调查公司公开信息"}
      </button>
      {!company && <p>请先确认客户公司名称。</p>}
      {error && <p role="alert" className="error-message">{error}</p>}
      {result && <div aria-live="polite">
        <p className="fine-print">查询对象：{result.company}{result.country ? ` · ${result.country}` : ""} · {new Date(result.searched_at).toLocaleString()}</p>
        {result.status === "running" && <p>查询仍在进行，请稍后刷新页面。</p>}
        {result.status === "failed" && <p>
          {result.summary === "PROVIDER_ACCOUNT_UNAVAILABLE"
            ? "搜索服务暂不可用，请稍后重试。"
            : result.summary === "PROVIDER_KEY_INVALID"
              ? "DeepSeek 密钥已失效，请更新后端配置后再试。"
              : result.summary === "RESEARCH_SEARCH_UNAVAILABLE"
                ? "网页搜索暂不可用，请稍后重试。"
              : "查询失败，可稍后重试。客户资料未受影响。"}
        </p>}
        {result.status === "no_evidence" && <p>本次未找到名称相关的公开链接。可先补全客户国家，再重新调查；也可用名片上的官网人工核对。</p>}
        {result.status === "succeeded" && <>
          {result.summary && <>
            <h3>AI 初步整理（未确认身份）</h3>
            <pre className="source-text">{result.summary}</pre>
          </>}
          {!result.summary && <p className="fine-print">本次未生成 AI 摘要，请先查看候选网页并核对公司身份。</p>}
          <h3>候选网页</h3>
          <ul>{result.sources.map((source) => <li key={source.index}>
            [{source.index}] <a href={source.url} target="_blank" rel="noopener noreferrer">{source.title}</a>
            {source.page_status === "name_found" && <p className="fine-print">已读取页面，出现完整公司名称。{source.excerpt}</p>}
            {source.page_status === "name_not_found" && <p className="fine-print">已读取页面，未发现完整公司名称。</p>}
            {source.page_status === "not_opened" && <p className="fine-print">页面暂未读取，请打开链接核对。{source.body && ` 搜索片段：${source.body}`}</p>}
          </li>)}</ul>
          <p className="fine-print">同名公司的来源不能合并使用；AI 整理和搜索结果都不等于身份认证。</p>
        </>}
      </div>}
    </section>
  );
}

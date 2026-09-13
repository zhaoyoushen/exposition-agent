"use client";

import Link from "next/link";
import { useState } from "react";
import { ApiError, getHealth, type HealthResponse } from "@/lib/api-client";

type CheckState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "success"; result: HealthResponse; elapsed: number }
  | { kind: "error"; message: string; requestId?: string };

/** 浏览器交互组件：每次点击都发送真实请求，不用本地模拟数据填充结果。 */
export function HealthPanel() {
  const [state, setState] = useState<CheckState>({ kind: "idle" });

  async function checkConnection() {
    setState({ kind: "loading" });
    const started = performance.now();
    try {
      const result = await getHealth();
      setState({ kind: "success", result, elapsed: Math.round(performance.now() - started) });
    } catch (error) {
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : "连接失败，请重试。",
        requestId: error instanceof ApiError ? error.requestId : undefined,
      });
    }
  }

  return (
    <main className="diagnostic-main">
      <Link className="back-link" href="/">
        ← 返回首页
      </Link>
      <div className="diagnostic-title">
        <div>
          <p className="eyebrow">M0 · 开发联调</p>
          <h1>第一条请求，从这里开始。</h1>
          <p>验证网页是否能收到 Python 后端的真实响应。</p>
        </div>
        <span className="outline-badge">仅开发环境</span>
      </div>
      <div className="diagnostic-grid">
        <section className="panel" aria-labelledby="connection-title">
          <div className="panel-heading">
            <h2 id="connection-title">服务连接</h2>
            <span className="method">GET</span>
          </div>
          <code className="endpoint">/api/v1/health</code>
          <div className={`connection-state ${state.kind}`} role="status" aria-live="polite">
            <span className="status-dot" aria-hidden="true" />
            {state.kind === "idle" && "等待检查"}
            {state.kind === "loading" && "正在连接…"}
            {state.kind === "success" && "后端连接成功"}
            {state.kind === "error" && "后端连接失败"}
          </div>
          {state.kind === "error" && (
            <div className="error-message" role="alert">
              <p>{state.message}</p>
              {state.requestId && <small>请求 ID：{state.requestId}</small>}
            </div>
          )}
          {state.kind === "success" && (
            <dl className="response-fields">
              <div>
                <dt>服务</dt>
                <dd>{state.result.service}</dd>
              </div>
              <div>
                <dt>版本</dt>
                <dd>{state.result.version}</dd>
              </div>
              <div>
                <dt>往返耗时</dt>
                <dd>{state.elapsed} ms</dd>
              </div>
              <div>
                <dt>服务端时间</dt>
                <dd>{state.result.timestamp}</dd>
              </div>
              <div>
                <dt>请求 ID</dt>
                <dd>{state.result.request_id}</dd>
              </div>
            </dl>
          )}
          <button
            className="button primary"
            disabled={state.kind === "loading"}
            onClick={checkConnection}
          >
            {state.kind === "loading" ? "检查中…" : state.kind === "idle" ? "检查连接" : "重新检查"}
            <span aria-hidden="true">↗</span>
          </button>
          <p className="fine-print">这里只检查 API 存活状态；账号、数据库和 AI 尚未接入。</p>
        </section>
        <aside className="panel learning-panel">
          <p className="eyebrow">沿着请求读代码</p>
          <h2>从页面到 Python</h2>
          <ol className="request-path">
            <li>
              <strong>01 · 页面触发</strong>
              <code>health-panel.tsx</code>
              <span>点击按钮，开始一次异步请求。</span>
            </li>
            <li>
              <strong>02 · 统一客户端</strong>
              <code>api-client.ts</code>
              <span>处理超时、错误和返回格式。</span>
            </li>
            <li>
              <strong>03 · Python 入口</strong>
              <code>main.py → health.py</code>
              <span>生成请求 ID，返回结构化响应。</span>
            </li>
          </ol>
          <p className="fine-print">下一步可以停止后端，再点一次检查，观察失败反馈。</p>
        </aside>
      </div>
    </main>
  );
}

"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { apiRequest } from "@/lib/api-client";
import { useAuth } from "./auth-provider";
import { AudioRecorder } from "./audio-recorder";
import { ImageRecognizer } from "./image-recognizer";

/** 新客户仅是页面草稿；首次提交非空原文时才执行建客户事务。 */
export function NewLead({ exhibitionId }: { exhibitionId: string }) {
  const { session, loading } = useAuth();
  const router = useRouter();
  useEffect(() => {
    if (!loading && !session)
      router.replace(`/login?next=${encodeURIComponent(`/exhibitions/${exhibitionId}/leads/new`)}`);
  }, [loading, session, router, exhibitionId]);
  if (loading || !session) return <main className="diagnostic-main"><p>正在恢复登录…</p></main>;
  return <NewLeadEditor key={`${session.user.id}:${exhibitionId}`} exhibitionId={exhibitionId} />;
}

function NewLeadEditor({ exhibitionId }: { exhibitionId: string }) {
  const router = useRouter();
  const [conversationId, setConversationId] = useState("");
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [recognizing, setRecognizing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const leadId = useRef<string | null>(null);
  const messageId = useRef<string | null>(null);
  const attemptId = useRef<string | null>(null);
  const saving = useRef(false);

  useEffect(() => {
    let active = true;
    // 公共会话只用于在客户尚未存在时校验图片/语音归属，不提交公共消息。
    apiRequest(`/exhibitions/${exhibitionId}/conversation`)
      .then((data) => { if (active) setConversationId((data as { id: string }).id); })
      .catch((err) => { if (active) setError(err instanceof Error ? err.message : "展会加载失败。"); });
    return () => { active = false; };
  }, [exhibitionId]);

  async function saveFirst(content: string) {
    if (!content.trim()) return;
    if (saving.current) throw new Error("上一条内容仍在保存，请稍候。");
    saving.current = true;
    setBusy(true);
    setError("");
    setNotice("正在保存客户与第一条原文…");
    const customerKey = leadId.current ?? crypto.randomUUID();
    const messageKey = messageId.current ?? crypto.randomUUID();
    leadId.current = customerKey;
    messageId.current = messageKey;
    try {
      const saved = (await apiRequest(`/exhibitions/${exhibitionId}/leads/with-message`, {
        method: "POST",
        body: JSON.stringify({ client_lead_id: customerKey, client_message_id: messageKey, content: content.trim() }),
      })) as { lead_id: string; message_id: string };
      setNotice("原文已保存，正在整理…");
      try {
        const key = attemptId.current ?? crypto.randomUUID();
        attemptId.current = key;
        await apiRequest(`/messages/${saved.message_id}/process`, {
          method: "POST",
          body: JSON.stringify({ attempt_id: key }),
        }, { timeoutMs: 90000 });
      } catch {
        // 原文已提交；客户详情会显示整理失败及重试入口，不能再建第二个客户。
      }
      router.replace(`/leads/${saved.lead_id}`);
    } catch (err) {
      // 超时可能发生在数据库提交之后；先按客户端客户 ID 查询，避免用户重试建出第二条。
      const restored = await apiRequest(`/leads/${customerKey}`).catch(() => null);
      if (restored) {
        router.replace(`/leads/${customerKey}`);
        return;
      }
      setError(err instanceof Error ? err.message : "保存失败，原文仍在页面中，请重试。");
      setNotice("");
      setBusy(false);
      saving.current = false;
      throw err;
    }
  }

  return (
    <main className="diagnostic-main">
      <Link href={`/exhibitions/${exhibitionId}`}>← 返回客户列表</Link>
      <h1 className="workspace-title">新建客户</h1>
      <p className="fine-print">此时还没有创建客户。输入并保存第一条内容后，才会出现在客户列表中。</p>
      {error && <p role="alert" className="error-message">{error}</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      <section className="panel form-stack">
        <h2>记录交流</h2>
        {conversationId && (
          <>
            <AudioRecorder
              conversationId={conversationId}
              guide="new_customer"
              blocked={busy || recognizing}
              onTextConfirmed={(transcript) => saveFirst([text.trim(), transcript].filter(Boolean).join("\n"))}
            />
            <ImageRecognizer
              conversationId={conversationId}
              blocked={busy}
              onBusyChange={setRecognizing}
              onRecognized={(recognized) => setText((current) => current.trim() ? `${current.trim()}\n${recognized}` : recognized)}
            />
          </>
        )}
        <form className="form-stack" onSubmit={(event) => { event.preventDefault(); void saveFirst(text).catch(() => undefined); }}>
          <label>
            第一条交流原文
            <textarea
              required
              maxLength={12000}
              rows={8}
              value={text}
              disabled={busy || recognizing}
              onChange={(event) => setText(event.target.value)}
              placeholder="例如：公司、联系人、国家、产品需求和下一步计划…"
            />
          </label>
          <button className="button primary" disabled={busy || recognizing || !text.trim()}>
            {busy ? "正在保存和整理…" : "保存客户并整理"}
          </button>
        </form>
      </section>
    </main>
  );
}

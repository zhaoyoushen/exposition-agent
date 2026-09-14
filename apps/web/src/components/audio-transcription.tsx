"use client";

import { useEffect, useRef, useState } from "react";
import { apiRequest } from "@/lib/api-client";

type Transcript = {
  status: "not_started" | "running" | "failed" | "succeeded";
  original_text: string | null;
  message_id: string | null;
  error_code?: string | null;
};

/** 转写原文在服务器恢复；修正后单独保存消息，整理失败复用该消息。 */
export function AudioTranscription({
  audioId,
  expired,
  blocked,
  onMessageSaved,
}: {
  audioId: string;
  expired: boolean;
  blocked?: boolean;
  onMessageSaved?: () => Promise<void>;
}) {
  const [data, setData] = useState<Transcript | null>(null);
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const requestVersion = useRef(0);
  const path = `/audio-assets/${audioId}/transcription`;
  useEffect(() => {
    let active = true;
    const version = requestVersion.current;
    apiRequest(path)
      .then((result) => {
        if (!active || requestVersion.current !== version) return;
        const restored = result as Transcript;
        setData(restored);
        setContent(restored.original_text ?? "");
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [path]);

  async function transcribe() {
    requestVersion.current++;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = (await apiRequest(
        path,
        { method: "POST" },
        { timeoutMs: 90000 },
      )) as Transcript;
      setData(result);
      if (result.status === "succeeded") setContent(result.original_text ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : "转写请求失败，请刷新状态后重试。");
    } finally {
      setBusy(false);
    }
  }
  async function save() {
    setBusy(true);
    setError("");
    try {
      const message = (await apiRequest(`/audio-assets/${audioId}/message`, {
        method: "POST",
        body: JSON.stringify({ content }),
      })) as { id: string };
      setData((current) => current && { ...current, message_id: message.id });
      setNotice("文字已保存到会话。请在客户记录中整理，展会随手记请先选择客户。");
      await onMessageSaved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败，修正文字仍保留在本页。");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div aria-label="录音转写">
      {data?.status !== "succeeded" && (
        <button
          type="button"
          className="text-button"
          disabled={busy || blocked || expired}
          onClick={transcribe}
        >
          {busy ? "正在转写…" : data?.status === "running" ? "刷新转写 / 超时重试" : "转写录音"}
        </button>
      )}
      {data?.status === "running" && (
        <p role="status">录音正在转写，请稍后刷新状态；超过两分钟可重试。</p>
      )}
      {data?.status === "failed" && (
        <p role="alert" className="error-message">
          {data.error_code === "TRANSCRIPTION_NOT_CONFIGURED"
            ? "转写服务尚未配置，录音已保留。可继续使用文字入口。"
            : "转写未完成，录音已保留。请重试或使用文字入口。"}
        </p>
      )}
      {data?.status === "succeeded" && (
        <>
          <details>
            <summary>查看原始转写</summary>
            <p>{data.original_text}</p>
          </details>
          {data.message_id ? (
            <p className="fine-print">转写文字已保存到会话，后续请在会话中追加更正或重试整理。</p>
          ) : (
            <>
              <label>
                核对转写文字
                <textarea
                  aria-label="核对转写文字"
                  rows={4}
                  maxLength={12000}
                  value={content}
                  disabled={busy || blocked}
                  onChange={(event) => setContent(event.target.value)}
                />
              </label>
              <p className="fine-print">修正尚未保存时仅留在本页，刷新会恢复原始转写。</p>
              <button
                type="button"
                className="button secondary"
                disabled={busy || blocked || !content.trim()}
                onClick={save}
              >
                {busy ? "正在保存文字…" : "保存核对文字到会话"}
              </button>
            </>
          )}
        </>
      )}
      {blocked && <p className="fine-print">请先保存当前草稿或等待当前操作完成。</p>}
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {notice && <p className="notice">{notice}</p>}
    </div>
  );
}

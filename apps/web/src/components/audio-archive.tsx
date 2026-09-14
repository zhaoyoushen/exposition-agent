"use client";

import { useEffect, useRef, useState } from "react";
import { apiRequest } from "@/lib/api-client";
import { AudioTranscription } from "./audio-transcription";

type Asset = {
  id: string;
  status: "pending" | "uploaded" | "deleting" | "deleted";
  content_type: string;
  byte_size: number;
  created_at: string;
  duration_ms: number | null;
  expires_at: string;
  expired: boolean;
};
type Page = { items: Asset[]; next_offset: number | null };

/** 从服务端恢复当前会话的音频清单；下载通过鉴权 API，不暴露私有存储地址。 */
export function AudioArchive({
  conversationId,
  revision,
  onDeleted,
  onMessageSaved,
  blocked,
}: {
  conversationId: string;
  revision: number;
  onDeleted?: (id: string) => void;
  onMessageSaved?: () => Promise<void>;
  blocked?: boolean;
}) {
  const [data, setData] = useState<Page>({ items: [], next_offset: null });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let active = true;
    apiRequest(`/conversations/${conversationId}/audio`)
      .then((result) => {
        if (active) {
          setData(result as Page);
          setError("");
        }
      })
      .catch((err) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [conversationId, revision]);
  async function download(asset: Asset) {
    setBusy(true);
    setError("");
    try {
      const blob = (await apiRequest(
        `/audio-assets/${asset.id}/content`,
        {},
        { blob: true, timeoutMs: 60000 },
      )) as Blob;
      if (!mounted.current) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `recording.${asset.content_type === "audio/mp4" ? "m4a" : asset.content_type === "audio/ogg" ? "ogg" : "webm"}`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "下载失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  async function more() {
    setBusy(true);
    try {
      const next = (await apiRequest(
        `/conversations/${conversationId}/audio?offset=${data.next_offset}`,
      )) as Page;
      setData({ items: [...data.items, ...next.items], next_offset: next.next_offset });
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载失败。");
    } finally {
      setBusy(false);
    }
  }
  async function retry(asset: Asset, file: File) {
    setBusy(true);
    setError("");
    try {
      const saved = (await apiRequest(
        `/conversations/${conversationId}/audio/${asset.id}`,
        {
          method: "PUT",
          body: file,
          headers: { "Content-Type": asset.content_type },
        },
        { timeoutMs: 90000 },
      )) as Asset;
      if (mounted.current)
        setData((current) => ({
          ...current,
          items: current.items.map((item) => (item.id === saved.id ? saved : item)),
        }));
    } catch (err) {
      if (mounted.current)
        setError(err instanceof Error ? err.message : "重试失败，请保留原文件。");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  async function remove(asset: Asset) {
    setBusy(true);
    setError("");
    try {
      const result = (await apiRequest(
        `/audio-assets/${asset.id}`,
        { method: "DELETE" },
        { timeoutMs: 60000 },
      )) as Asset;
      if (!mounted.current) return;
      setData((current) => ({
        ...current,
        items:
          result.status === "deleted"
            ? current.items.filter((item) => item.id !== result.id)
            : current.items.map((item) => (item.id === result.id ? result : item)),
      }));
      setNotice(
        result.status === "deleted"
          ? "录音已删除。"
          : "录音访问已关闭，存储删除暂未完成，可点击重试删除。",
      );
      setConfirmId(null);
      onDeleted?.(asset.id);
    } catch (err) {
      if (mounted.current) setError(err instanceof Error ? err.message : "删除失败，请重试。");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <div aria-label="已上传录音">
      <h4>会话录音</h4>
      {data.items.length === 0 && <p className="fine-print">暂无录音上传记录。</p>}
      {data.items.map((asset) => (
        <div key={asset.id} className="history-message">
          <p className="fine-print">
            {new Date(asset.created_at).toLocaleString()} · {Math.ceil(asset.byte_size / 1024)} KB ·{" "}
            {asset.status === "deleting"
              ? "访问已关闭，等待删除"
              : asset.expired
                ? "已到期，等待清理"
                : asset.status === "uploaded"
                  ? "录音已上传"
                  : "上传未完成，请保留原文件"}
          </p>
          <p className="fine-print">
            {asset.duration_ms === null
              ? "旧录音未校验时长"
              : `时长 ${(asset.duration_ms / 1000).toFixed(1)} 秒`}{" "}
            · 到期：{new Date(asset.expires_at).toLocaleString()}
          </p>
          {asset.status === "uploaded" && !asset.expired && (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => download(asset)}
            >
              下载已上传录音
            </button>
          )}
          {asset.status === "pending" && !asset.expired && (
            <label className="fine-print">
              选择原文件重试上传
              <input
                type="file"
                accept="audio/webm,audio/mp4,audio/ogg,.webm,.m4a,.ogg"
                disabled={busy}
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  if (file) void retry(asset, file);
                }}
              />
            </label>
          )}
          {asset.status === "uploaded" && (
            <AudioTranscription
              audioId={asset.id}
              expired={asset.expired}
              blocked={blocked || busy}
              onMessageSaved={onMessageSaved}
            />
          )}
          {confirmId === asset.id ? (
            <div className="lead-actions">
              <p>
                删除这段录音？服务器录音将不可恢复。已保存的会话文字仍保留；尚未保存的转写请先保存为文字。
              </p>
              <button
                type="button"
                className="button secondary"
                disabled={busy}
                onClick={() => remove(asset)}
              >
                确认删除录音
              </button>
              <button
                type="button"
                className="text-button"
                disabled={busy}
                onClick={() => setConfirmId(null)}
              >
                取消删除
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="text-button"
              disabled={busy}
              onClick={() => setConfirmId(asset.id)}
            >
              {asset.status === "deleting" ? "重试删除" : "删除录音"}
            </button>
          )}
        </div>
      ))}
      {data.next_offset !== null && (
        <button type="button" className="text-button" disabled={busy} onClick={more}>
          加载更早录音
        </button>
      )}
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {notice && <p className="notice">{notice}</p>}
    </div>
  );
}

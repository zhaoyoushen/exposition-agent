"use client";

import { useState } from "react";
import { apiRequest } from "@/lib/api-client";

/** 拍照或选择图片后识别为可编辑文字；图片不保存，提交仍使用既有文字确认流程。 */
export function ImageRecognizer({
  conversationId,
  blocked,
  onRecognized,
  onBusyChange,
  saveTarget = "客户记录",
}: {
  conversationId: string;
  blocked: boolean;
  onRecognized: (text: string) => void;
  onBusyChange: (busy: boolean) => void;
  saveTarget?: "客户记录" | "展会随手记";
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [rawText, setRawText] = useState("");

  async function recognize(file: File | undefined) {
    if (!file) return;
    setError("");
    setNotice("");
    setRawText("");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) {
      setError("请选择不超过 5 MB 的 JPEG、PNG 或 WebP 图片。");
      return;
    }
    setBusy(true);
    onBusyChange(true);
    try {
      const result = (await apiRequest(
        `/conversations/${conversationId}/image-recognition`,
        { method: "POST", body: file, headers: { "Content-Type": file.type } },
        { timeoutMs: 82000 },
      )) as {
        status: string;
        original_text: string | null;
        localized_text?: string | null;
        localization_status?: "succeeded" | "failed";
        error_code?: string;
      };
      if (result.status !== "succeeded" || !result.original_text)
        throw new Error(result.error_code === "IMAGE_RECOGNITION_NOT_CONFIGURED"
          ? "尚未配置百炼密钥，请联系管理员。"
          : "图片识别失败，请换一张清晰照片重试。");
      const localized = result.localized_text || result.original_text;
      onRecognized(localized);
      setRawText(result.original_text);
      setNotice(result.localization_status === "failed"
        ? "文字已识别，但中文转换未完成；已填入原文，请手工核对国家、城市等信息。"
        : "中文识别结果已填入下方。请对照原文核对姓名、公司、邮箱、国家和城市，再保存。",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "图片识别失败，请重试。");
    } finally {
      setBusy(false);
      onBusyChange(false);
    }
  }

  return (
    <div className="form-stack image-recognizer">
      <label>
        拍照或选择名片、手写笔记图片
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp"
          capture="environment"
          disabled={blocked || busy}
          onChange={(event) => {
            void recognize(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
      </label>
      {busy && <p role="status">正在识别图片…</p>}
      {notice && <p role="status" className="notice">{notice}</p>}
      {rawText && (
        <details>
          <summary>查看图片原始识别文字</summary>
          <pre className="source-text">{rawText}</pre>
        </details>
      )}
      {error && <p role="alert" className="error-message">{error}</p>}
      <p className="fine-print">图片仅用于本次识别；识别文字可在下方修改，保存后才会进入{saveTarget}。</p>
    </div>
  );
}

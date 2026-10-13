"use client";

import { useEffect, useRef, useState } from "react";
import { apiRequest, streamTranscription } from "@/lib/api-client";

const MAX_SECONDS = 180;
const MAX_BYTES = 10 * 1024 * 1024;
const FORMATS = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"];
type Phase = "idle" | "requesting" | "recording" | "stopping" | "transcribing" | "saving";
type RecordingGuide = "new_customer" | "customer_update" | "exhibition";

function microphoneError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "麦克风权限未开启，请在浏览器中允许后重试，也可以继续输入文字。";
  if (name === "NotFoundError") return "没有找到麦克风，请连接设备后重试。";
  if (name === "NotReadableError") return "麦克风暂时无法使用，请关闭占用麦克风的程序后重试。";
  return "无法开始录音，请重试或继续输入文字。";
}

/** 录音结束后只向一次性转写接口提交内存中的 Blob；请求完成便释放字节。
 * MediaRecorder 的 stop 回调可能晚于按钮点击，类似 .NET 异步事件收尾；
 * 不能在最后一段 dataavailable 到达前调用模型。服务端不写录音对象。
 */
export function AudioRecorder({
  conversationId,
  guide,
  onMessageSaved,
  onTextConfirmed,
  blocked,
}: {
  conversationId?: string;
  guide?: RecordingGuide;
  onMessageSaved?: (messageId: string) => Promise<void>;
  onTextConfirmed?: (content: string) => Promise<void>;
  blocked?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [transcriptionSeconds, setTranscriptionSeconds] = useState(0);
  const [originalText, setOriginalText] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [preview, setPreview] = useState("");
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const generation = useRef(0);
  const messageId = useRef<string | null>(null);
  const active = useRef(false);

  function releaseMedia() {
    if (timer.current !== null) clearInterval(timer.current);
    timer.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  }

  useEffect(() => {
    return () => {
      // 取消仍在等待的授权，忽略已卸载页面的异步转写响应。
      // eslint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
      const current = recorder.current;
      if (current && current.state !== "inactive") current.stop();
      releaseMedia();
    };
  }, []);

  useEffect(() => {
    if (phase === "idle" && (!originalText || saved)) return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [phase, originalText, saved]);

  useEffect(() => {
    if (phase !== "transcribing") return;
    const startedAt = performance.now();
    const clock = setInterval(() => {
      setTranscriptionSeconds(Math.floor((performance.now() - startedAt) / 1000));
    }, 500);
    return () => clearInterval(clock);
  }, [phase]);

  async function transcribe(blob: Blob, ticket: number) {
    if (!conversationId) {
      setNotice("设备检查完成，录音已丢弃，没有上传或保存。");
      setPhase("idle");
      return;
    }
    setTranscriptionSeconds(0);
    setPhase("transcribing");
    setError("");
    setPreview("");
    try {
      const originalText = await streamTranscription(
        `/conversations/${conversationId}/transient-transcription`,
        blob,
        (text) => {
          if (ticket === generation.current) setPreview(text);
        },
      );
      if (ticket !== generation.current) return;
      setOriginalText(originalText);
      setContent(originalText);
      setSaved(false);
      messageId.current = null;
      setNotice("转写完成，原录音已丢弃。请核对文字并保存。");
    } catch (err) {
      if (ticket === generation.current) {
        setPreview("");
        setError(
          err instanceof Error
            ? `${err.message} 录音未保存，请重新录制或使用文字输入。`
            : "转写失败，录音未保存。请重新录制或使用文字输入。",
        );
      }
    } finally {
      if (ticket === generation.current) {
        setPreview("");
        setPhase("idle");
      }
    }
  }

  function stop() {
    const current = recorder.current;
    if (current?.state === "recording") {
      setPhase("stopping");
      current.stop();
      releaseMedia();
    }
  }

  async function start() {
    if (active.current || phase !== "idle" || (originalText && !saved)) return;
    if (saved) {
      setOriginalText(null);
      setContent("");
      setSaved(false);
    }
    setError("");
    setNotice("");
    if (!window.isSecureContext) {
      setError("录音需要 HTTPS 或本机 localhost 地址，请继续输入文字。");
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("当前浏览器不支持录音，请更换浏览器或继续输入文字。");
      return;
    }
    const mimeType = FORMATS.find((format) => MediaRecorder.isTypeSupported(format));
    if (!mimeType) {
      setError("当前浏览器没有支持的录音格式，请继续输入文字。");
      return;
    }
    active.current = true;
    const ticket = ++generation.current;
    setPhase("requesting");
    try {
      const media = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (ticket !== generation.current) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = media;
      const current = new MediaRecorder(media, { mimeType });
      recorder.current = current;
      const chunks: Blob[] = [];
      let bytes = 0;
      let oversized = false;
      current.ondataavailable = (event) => {
        if (ticket !== generation.current || oversized) return;
        bytes += event.data.size;
        if (bytes > MAX_BYTES) {
          oversized = true;
          chunks.length = 0;
          setError("录音超过 10 MB，请缩短录音后重试。当前录音不会保存。");
          stop();
        } else if (event.data.size) chunks.push(event.data);
      };
      current.onerror = () => {
        if (ticket === generation.current) {
          setError("录音意外中断，本次录音未保存。请重新录制或使用文字输入。");
          releaseMedia();
        }
      };
      current.onstop = () => {
        if (ticket !== generation.current) return;
        releaseMedia();
        active.current = false;
        recorder.current = null;
        if (oversized) {
          setPhase("idle");
          return;
        }
        if (!chunks.length) {
          setError("没有录到音频，本次录音未保存。请检查麦克风后重试。");
          setPhase("idle");
          return;
        }
        const blob = new Blob(chunks, { type: current.mimeType || mimeType });
        chunks.length = 0;
        void transcribe(blob, ticket);
      };
      current.start(1000);
      setSeconds(0);
      setPhase("recording");
      const startedAt = performance.now();
      timer.current = setInterval(() => {
        const elapsed = Math.floor((performance.now() - startedAt) / 1000);
        setSeconds(elapsed);
        if (elapsed >= MAX_SECONDS) {
          setNotice("已达到 3 分钟，录音自动停止并转写。");
          stop();
        }
      }, 250);
    } catch (err) {
      if (ticket !== generation.current) return;
      releaseMedia();
      active.current = false;
      recorder.current = null;
      setPhase("idle");
      setError(microphoneError(err));
    }
  }

  async function save() {
    if (!conversationId || !content.trim()) return;
    setPhase("saving");
    setError("");
    const key = messageId.current ?? crypto.randomUUID();
    messageId.current = key;
    try {
      if (onTextConfirmed) {
        await onTextConfirmed(content.trim());
        setSaved(true);
        setNotice("客户及核对文字已保存，正在打开客户详情…");
        return;
      }
      const message = (await apiRequest(`/conversations/${conversationId}/messages`, {
        method: "POST",
        body: JSON.stringify({ client_message_id: key, content }),
      })) as { id: string };
      setSaved(true);
      setNotice(
        guide === "exhibition"
          ? "文字已保存。请在下方展会记录中选择客户或保留为笔记。"
          : "文字已保存，正在自动整理…",
      );
      try {
        await onMessageSaved?.(message.id);
        if (onMessageSaved && guide !== "exhibition") setNotice("自动整理完成，请核对结果并确认。");
      } catch {
        setNotice(
          guide === "exhibition"
            ? "文字已保存；列表刷新失败，请刷新页面查看记录。"
            : "文字已保存，但自动整理未完成。请在下方点“整理 / 重试”。",
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "文字保存失败，请保留当前页面并重试。");
    } finally {
      setPhase("idle");
    }
  }

  return (
    <section className="audio-recorder" aria-label="录音">
      <h3>录音转写</h3>
      <p className="fine-print">
        {conversationId
          ? "停止后自动转写；百炼有中间结果时会显示预览，最终结果出来后请核对并保存。本应用不保存原录音。"
          : "仅检查麦克风，停止后立即丢弃录音；不会上传或保存。"}
      </p>
      {phase === "transcribing" && preview && (
        <p className="notice" aria-label="转写预览">
          {preview}（识别中，文字可能变化）
        </p>
      )}
      {conversationId && (
        <p className="fine-print">识别方式由服务器配置；使用百炼时，录音会发送到阿里云处理。</p>
      )}
      {guide && <RecordingTips guide={guide} />}
      <p role="status">
        {phase === "requesting"
          ? "等待麦克风授权…"
          : phase === "stopping"
            ? "正在结束录音…"
            : phase === "transcribing"
              ? `正在识别，已等待 ${transcriptionSeconds} 秒；原录音仅在请求中暂存…`
              : phase === "saving"
                ? saved && guide !== "exhibition"
                  ? "文字已保存，正在自动整理…"
                  : "正在保存文字…"
                : `${phase === "recording" ? "正在录音" : "录音时长"} ${Math.floor(seconds / 60)
                    .toString()
                    .padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`}
      </p>
      <div className="lead-actions">
        {phase === "idle" && (
          <button
            type="button"
            className="button secondary"
            disabled={blocked || (!!originalText && !saved)}
            onClick={start}
          >
            开始录音
          </button>
        )}
        {phase === "recording" && (
          <button type="button" className="button primary" onClick={stop}>
            停止录音
          </button>
        )}
        {phase === "requesting" && (
          <button
            type="button"
            className="button secondary"
            onClick={() => {
              generation.current++;
              active.current = false;
              setPhase("idle");
            }}
          >
            取消等待
          </button>
        )}
      </div>
      {originalText && (
        <div className="form-stack" aria-label="录音转写文字">
          <details>
            <summary>查看原始转写</summary>
            <p>{originalText}</p>
          </details>
          {saved ? (
            <p className="fine-print">核对文字已保存到会话，原录音没有保留。</p>
          ) : (
            <>
              <label>
                核对转写文字
                <textarea
                  aria-label="核对转写文字"
                  rows={4}
                  maxLength={12000}
                  value={content}
                  disabled={phase !== "idle" || blocked}
                  onChange={(event) => {
                    setContent(event.target.value);
                    messageId.current = null;
                  }}
                />
              </label>
              <p className="fine-print">尚未保存的文字仅在本页，刷新后无法恢复。</p>
              <div className="lead-actions">
                <button
                  type="button"
                  className="button secondary"
                  disabled={phase !== "idle" || blocked || !content.trim()}
                  onClick={save}
                >
                  保存核对文字到会话
                </button>
                <button
                  type="button"
                  className="text-button"
                  disabled={phase !== "idle"}
                  onClick={() => {
                    if (!window.confirm("放弃未保存的转写文字？")) return;
                    setOriginalText(null);
                    setContent("");
                    messageId.current = null;
                  }}
                >
                  放弃转写文字
                </button>
              </div>
            </>
          )}
        </div>
      )}
      {notice && <p className="notice">{notice}</p>}
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      <p className="fine-print">每段最多 3 分钟。转写失败需重新录制，也可以直接输入文字。</p>
    </section>
  );
}

/** 口述清单对应现有客户字段；用于提醒用户，未知项不要求猜测或补齐。 */
function RecordingTips({ guide }: { guide: RecordingGuide }) {
  const isNew = guide === "new_customer";
  return (
    <aside className="recording-guide" aria-label="录音内容提示">
      <p>
        <strong>{isNew ? "新客户录音建议：" : "录音建议："}</strong>
        公司与联系人、产品需求、数量和价格、交付与下一步，知道多少说多少。
      </p>
      <details>
        <summary>查看完整口述清单</summary>
        <ul>
          <li>客户是谁：公司、联系人、国家/城市、业务类型，以及电话、邮箱或其他联系方式。</li>
          <li>
            想要什么：产品名称、材质、规格、颜色、型号、用途和定制要求；有多个产品就分别说清。
          </li>
          <li>采购条件：每款数量、提到的起订量、目标价格，并说清币种及“每件/每款/总价”。</li>
          <li>交付与沟通：期望交期、交付地点、样品或报价要求，以及重要的限制条件。</li>
          <li>下一步：谁负责做什么、何时跟进；日期尽量说具体，其他备注也可补充。</li>
          {guide === "customer_update" && (
            <li>补充已有客户时，明确哪些信息变了；纠错可说旧值和新值，需要清空的内容请直说。</li>
          )}
          {guide === "exhibition" && (
            <li>暂时不确定属于哪位客户也可以先录；保存文字后再选择客户或保留为展会笔记。</li>
          )}
        </ul>
        <p>
          示例：法国 Lyon 的 ABC 公司，联系人 John，想要两款有机棉袋，每款约 500 个，目标价每件 2
          欧元；请 Marie 下周二前发报价和两个样品。
        </p>
        <p>没有问到的信息可以留空，不要为了填满字段猜测。转写和 AI 整理后仍需核对。</p>
      </details>
    </aside>
  );
}

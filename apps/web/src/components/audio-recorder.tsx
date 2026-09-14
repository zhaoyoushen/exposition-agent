"use client";

import { useEffect, useRef, useState } from "react";
import { apiRequest } from "@/lib/api-client";
import { AudioArchive } from "./audio-archive";

const MAX_SECONDS = 180;
const MAX_BYTES = 10 * 1024 * 1024;
const FORMATS = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"];
type Phase = "idle" | "requesting" | "recording" | "stopping";
type Clip = { url: string; extension: string; blob: Blob; id: string; saved: boolean };

function microphoneError(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "麦克风权限未开启，请在浏览器中允许后重试，也可以继续输入文字。";
  if (name === "NotFoundError") return "没有找到麦克风，请连接设备后重试。";
  if (name === "NotReadableError") return "麦克风暂时无法使用，请关闭占用麦克风的程序后重试。";
  return "无法开始录音，请重试或继续输入文字。";
}

/** 页面内真实录音；业务会话可上传并转写，开发设备页只回听下载。
 * getUserMedia 可能长时间等待授权，序号使取消后才到达的媒体流立即关闭。
 * stop 是异步收尾，须等最后的 dataavailable 和 stop 才能生成完整回听文件。
 */
export function AudioRecorder({
  conversationId,
  onMessageSaved,
  blocked,
}: {
  conversationId?: string;
  onMessageSaved?: () => Promise<void>;
  blocked?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [clip, setClip] = useState<Clip | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState(false);
  const [archiveRevision, setArchiveRevision] = useState(0);
  const recorder = useRef<MediaRecorder | null>(null);
  const stream = useRef<MediaStream | null>(null);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  const url = useRef<string | null>(null);
  const generation = useRef(0);
  const active = useRef(false);

  function releaseMedia() {
    if (timer.current !== null) clearInterval(timer.current);
    timer.current = null;
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  }

  useEffect(() => {
    return () => {
      // 这里需要递增最新请求序号来作废仍在等待的授权，不是清理某个旧 DOM 节点。
      // eslint-disable-next-line react-hooks/exhaustive-deps
      generation.current++;
      const current = recorder.current;
      if (current && current.state !== "inactive") current.stop();
      releaseMedia();
      if (url.current) URL.revokeObjectURL(url.current);
    };
  }, []);

  useEffect(() => {
    if ((!clip || clip.saved) && phase === "idle") return;
    function beforeUnload(event: BeforeUnloadEvent) {
      event.preventDefault();
      event.returnValue = "";
    }
    function beforeNavigation(event: MouseEvent) {
      const link = (event.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
      if (
        !link ||
        link.hasAttribute("download") ||
        link.target === "_blank" ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey ||
        event.button !== 0
      )
        return;
      if (link.pathname === location.pathname && link.search === location.search) return;
      if (!window.confirm("录音尚未上传，离开会丢失页面内录音。请先下载备份。仍要离开吗？")) {
        event.preventDefault();
        event.stopPropagation();
      }
    }
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", beforeNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", beforeNavigation, true);
    };
  }, [clip, phase]);

  function stop() {
    const current = recorder.current;
    if (current?.state === "recording") {
      setPhase("stopping");
      current.stop();
      releaseMedia();
    }
  }

  async function start() {
    if (active.current) return;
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
          setError("录音超过 10 MB，请缩短录音后重试。上一段回听如有则仍保留。");
          stop();
        } else if (event.data.size) chunks.push(event.data);
      };
      current.onerror = () => {
        if (ticket === generation.current) {
          setError("录音意外中断，请检查回听内容；可下载已录部分或重新录制。");
          releaseMedia();
        }
      };
      current.onstop = () => {
        if (ticket !== generation.current) return;
        releaseMedia();
        active.current = false;
        recorder.current = null;
        setPhase("idle");
        if (oversized) return;
        if (!chunks.length) {
          setError("没有录到音频，请检查麦克风后重试。上一段回听如有则仍保留。");
          return;
        }
        const blob = new Blob(chunks, { type: current.mimeType || mimeType });
        if (url.current) URL.revokeObjectURL(url.current);
        url.current = URL.createObjectURL(blob);
        setClip({
          blob,
          id: crypto.randomUUID(),
          saved: false,
          url: url.current,
          extension: blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : "webm",
        });
      };
      current.start(1000);
      setSeconds(0);
      setPhase("recording");
      const startedAt = performance.now();
      // 用单调时钟计算经过时间；不能用 dataavailable 次数充当秒数。
      timer.current = setInterval(() => {
        const elapsed = Math.floor((performance.now() - startedAt) / 1000);
        setSeconds(elapsed);
        if (elapsed >= MAX_SECONDS) {
          setNotice("已达到 3 分钟，录音自动停止。请回听并下载备份。");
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

  function discard() {
    if (url.current) URL.revokeObjectURL(url.current);
    url.current = null;
    setClip(null);
    setSeconds(0);
    setError("");
    setNotice("");
  }

  async function upload() {
    if (!clip || !conversationId || uploading) return;
    setUploading(true);
    setError("");
    const ticket = generation.current;
    try {
      const result = (await apiRequest(
        `/conversations/${conversationId}/audio/${clip.id}`,
        {
          method: "PUT",
          body: clip.blob,
          headers: { "Content-Type": clip.blob.type },
        },
        { timeoutMs: 90000 },
      )) as { id: string; status: string };
      if (result.id !== clip.id || result.status !== "uploaded")
        throw new Error("服务器未确认上传完成，请保留录音后重试。");
      if (ticket === generation.current) {
        setClip({ ...clip, saved: true });
        setNotice("录音已上传，刷新后可在会话录音中下载。尚未转写或整理成客户资料。");
        setArchiveRevision((value) => value + 1);
      }
    } catch (err) {
      if (ticket === generation.current)
        setError(err instanceof Error ? err.message : "上传失败，请保留录音后重试。");
    } finally {
      if (ticket === generation.current) setUploading(false);
    }
  }

  return (
    <section className="audio-recorder" aria-label="本地录音">
      <h3>录音备忘</h3>
      <p className="fine-print">
        {conversationId
          ? "停止录音后上传，再在会话录音中转写并核对文字；未上传前请下载备份。"
          : "录音仅暂存在本页，尚不支持上传和转写。请下载备份后再离开，文字仍可正常保存。"}
      </p>
      <p role="status">
        {phase === "requesting"
          ? "等待麦克风授权…"
          : phase === "stopping"
            ? "正在生成回听…"
            : `${phase === "recording" ? "正在录音" : "录音时长"} ${Math.floor(seconds / 60)
                .toString()
                .padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`}
      </p>
      <div className="lead-actions">
        {phase === "idle" && (
          <button type="button" className="button secondary" disabled={uploading} onClick={start}>
            {clip ? "重新录制" : "开始录音"}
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
      {clip && (
        <>
          <audio key={clip.url} controls src={clip.url} aria-label="录音回听" />
          <div className="lead-actions">
            <a
              className="button secondary"
              href={clip.url}
              download={`exhibition-recording.${clip.extension}`}
            >
              下载录音备份
            </a>
            <button
              type="button"
              className="text-button"
              disabled={phase !== "idle" || uploading}
              onClick={discard}
            >
              丢弃录音
            </button>
          </div>
          {conversationId && (
            <button
              type="button"
              className="button primary"
              disabled={phase !== "idle" || uploading || clip.saved}
              onClick={upload}
            >
              {uploading ? "正在上传录音…" : clip.saved ? "录音已上传" : "上传录音到当前会话"}
            </button>
          )}
          <p className="fine-print">重新录制成功后替换本段录音；需要保留请先下载。</p>
        </>
      )}
      {notice && <p className="notice">{notice}</p>}
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      <p className="fine-print">
        每段最多 3 分钟。录音时请保持页面在前台，切换账号或页面会清除尚未上传的录音。
      </p>
      {conversationId && (
        <AudioArchive
          conversationId={conversationId}
          revision={archiveRevision}
          onMessageSaved={onMessageSaved}
          blocked={blocked}
          onDeleted={(id) => {
            setClip((current) =>
              current?.id === id ? { ...current, saved: false, id: crypto.randomUUID() } : current,
            );
          }}
        />
      )}
    </section>
  );
}

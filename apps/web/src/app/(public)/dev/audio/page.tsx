import { notFound } from "next/navigation";
import Link from "next/link";
import { AudioRecorder } from "@/components/audio-recorder";

/** 开发期复用实际录音组件检查设备和失败路径；生产环境不可访问。 */
export default function AudioPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return (
    <main className="diagnostic-main">
      <h1>录音设备检查</h1>
      <AudioRecorder />
      <Link href="/dev/health">返回连接检查</Link>
    </main>
  );
}

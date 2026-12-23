import { notFound } from "next/navigation";
import { UiPreview } from "./ui-preview";

/**
 * 基础组件预览（EA-15）：给 Designer 做视觉验收、给 Playwright 做真实浏览器检查。
 * 和 /dev/health 一样只在开发服务器中提供，生产构建访问本路径返回 404。
 */
export default function UiPreviewPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <UiPreview />;
}

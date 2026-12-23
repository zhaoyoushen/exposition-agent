import { notFound } from "next/navigation";
import { JoinPreview } from "./join-preview";

/**
 * EA-03b /join 的状态预览（/dev/join?state=…）：给 Designer 做视觉验收，也是截图脚本的入口。
 * 和 /dev/team 一样只在开发服务器中提供，生产构建返回 404。
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ state?: string }>;
}) {
  if (process.env.NODE_ENV !== "development") notFound();
  const { state } = await searchParams;
  return <JoinPreview state={state ?? ""} />;
}

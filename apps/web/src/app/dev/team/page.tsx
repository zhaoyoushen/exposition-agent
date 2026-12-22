import { notFound } from "next/navigation";
import { TeamPreview } from "./team-preview";

/**
 * EA-03 团队界面的状态预览（/dev/team?state=…）：给 Designer 做视觉验收，也是截图脚本的入口。
 * 用真实组件 + 假数据，不连后端；和 /dev/ui 一样只在开发服务器中提供，生产构建返回 404。
 */
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ state?: string }>;
}) {
  if (process.env.NODE_ENV !== "development") notFound();
  const { state } = await searchParams;
  return <TeamPreview state={state ?? ""} />;
}

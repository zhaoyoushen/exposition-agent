import { notFound } from "next/navigation";
import { HealthPanel } from "./health-panel";

/** 联调工具只在开发服务器中提供，生产构建访问本路径返回 404。 */
export default function HealthPage() {
  if (process.env.NODE_ENV !== "development") notFound();
  return <HealthPanel />;
}

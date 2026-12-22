import { redirect } from "next/navigation";

/** 旧路由：“我的展会”已移到“我的”下面（visual-direction §4.3），旧链接和书签直接跳过去。 */
export default function LegacyExhibitionsPage() {
  redirect("/me/exhibitions");
}

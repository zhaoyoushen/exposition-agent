import { JoinPage } from "@/components/team/join-page";

/**
 * 接受团队邀请（EA-03、EA-03b）：链接形如 /join#t=<令牌>。
 * 不放在 (public) 或 (app) 路由组里：未登录时用公开页页眉页脚，登录后用返回条页面框，
 * 由 JoinPage 按状态选择（states.md §8.1“/join 的页面结构和加载态”）。
 */
export default function Page() {
  return <JoinPage />;
}

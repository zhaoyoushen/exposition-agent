/**
 * 读取类失败的通用原因句（states.md 通用规则“连接出错的通用文案”，EA-14 第 4 条归 EA-08）。
 *
 * 全应用只有这一份：外壳、同步面板、待处理、EA-03b 的邀请页都从这里取。用户看到的文字里不出现
 * “后端”“Python 服务”“接口”这类技术词；服务器 5xx 不显示服务器给的原文。
 * 这个文件不导入任何模块（`api-client.ts` 也用它，避免循环导入）。
 */
export type FailureReason = "network" | "timeout" | "server" | "unreadable";

export const FAILURE_TEXT: Record<FailureReason, string> = {
  network: "连接不上，请检查网络后再试一次。",
  timeout: "连接超时，请再试一次。",
  server: "服务暂时不可用，请稍后再试。",
  unreadable: "出了点问题，请刷新页面再试。",
};

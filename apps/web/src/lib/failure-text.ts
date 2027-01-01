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

/** 登录被拒绝时，展会设置、公司背景、发件人资料底部那一句（Designer login-refused.md）。 */
export const SETTINGS_REFUSED = "你的修改还在这一页，可以先复制。登录后要重新修改。";

/**
 * 页面上有用户还没存下的内容时用：回答读不懂的那一句叫用户刷新页面，照做就丢了内容，
 * 换成“服务暂时不可用，请稍后再试。”（PO 2026-12-25）。其他文字（包括服务器给的原因）原样返回。
 */
export function withoutRefresh(message: string): string {
  return message === FAILURE_TEXT.unreadable ? FAILURE_TEXT.server : message;
}

/**
 * 同步引擎用到的真实网络操作（`SyncApi` 的实现）。都走 `apiRequest`：登录令牌、超时、
 * 错误信封和读取类失败的通用原因句都在那里统一处理。
 *
 * 上传时 `X-Membership-Epoch` 用内容**存下那一刻**的 epoch（`membershipEpoch` 参数），不取当前值。
 */
import { apiRequest } from "../api-client";
import type { MeInfo, SyncApi } from "./sync";

/** 转写最长等多久：3 分钟录音的本机转写可能要一分多钟。 */
const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** 提交一条记录最长等多久。 */
const SUBMIT_TIMEOUT_MS = 15_000;

/** 转写服务“没认出文字”的错误码（后端 TranscriptionFailed）。 */
export const NO_SPEECH = "TRANSCRIPTION_INVALID_TEXT";

type MeBody = { user_id: string; membership_epoch: string; team: { id: string } };

export const queueApi: SyncApi = {
  async me(): Promise<MeInfo> {
    const body = (await apiRequest("/me")) as MeBody;
    return { userId: body.user_id, epoch: body.membership_epoch, teamId: body.team.id };
  },
  async notesConversation(exhibitionId: string): Promise<string> {
    const body = (await apiRequest(`/exhibitions/${exhibitionId}/conversation`)) as { id: string };
    return body.id;
  },
  async transcribe(conversationId: string, audio: Blob): Promise<string> {
    const body = (await apiRequest(
      `/conversations/${conversationId}/transient-transcription`,
      { method: "POST", body: audio, headers: { "Content-Type": audio.type || "audio/webm" } },
      { timeoutMs: TRANSCRIBE_TIMEOUT_MS },
    )) as { status: string; original_text: string | null; error_code?: string };
    if (body.status !== "succeeded") {
      // 没认出文字：明确的失败（录音保留，“没认出文字”）。其余（超时、服务暂时不可用、没配置）
      // 是暂时的，按 503 处理：下一轮再试，到期补传时“这次不删”。
      const code = body.error_code ?? "TRANSCRIPTION_FAILED";
      throw { status: code === NO_SPEECH ? 422 : 503, code };
    }
    return body.original_text ?? "";
  },
  async submit(conversationId, body, epoch) {
    return apiRequest(
      `/conversations/${conversationId}/messages`,
      { method: "POST", body: JSON.stringify(body) },
      { timeoutMs: SUBMIT_TIMEOUT_MS, membershipEpoch: epoch },
    );
  },
  async receipts(ids: string[]): Promise<string[]> {
    const body = (await apiRequest("/sync/receipts", {
      method: "POST",
      body: JSON.stringify({ client_ids: ids }),
    })) as { accepted: string[] };
    return body.accepted;
  },
};

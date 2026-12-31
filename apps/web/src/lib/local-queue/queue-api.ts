/**
 * 同步引擎用到的真实网络操作（`SyncApi` 的实现）。都走 `apiRequest`：登录令牌、超时、
 * 错误信封和读取类失败的通用原因句都在那里统一处理。
 *
 * 成功的回答也要认得出是我们服务器给的（EA-CLOUD-06）：酒店、展馆的登录页和改写回答的代理会给 200，
 * 正文却不是我们的。认不出就抛 `UNRECOGNISED`（没有明确结果），内容留在手机上，提交再按编号查回执。
 *
 * 上传时 `X-Membership-Epoch` 用内容**存下那一刻**的 epoch（`membershipEpoch` 参数），不取当前值。
 */
import type { DataFlow } from "@/content/data-use-notice";
import { apiRequest } from "../api-client";
import type { MeInfo, SendGuard, SyncApi } from "./sync";

/** 转写最长等多久：3 分钟录音的本机转写可能要一分多钟。 */
const TRANSCRIBE_TIMEOUT_MS = 120_000;
/** 名片识别：服务器整个请求最多 45 秒，留出上传照片的时间。 */
const CARD_TIMEOUT_MS = 60_000;
/** 提交一条记录最长等多久。 */
const SUBMIT_TIMEOUT_MS = 15_000;

/** 转写服务“没认出文字”的错误码（后端 TranscriptionFailed）。 */
export const NO_SPEECH = "TRANSCRIPTION_INVALID_TEXT";

/** 这张照片再试也没有用的结果：没认出文字、服务器没有配置识别。其余按暂时失败重试。 */
const CARD_FINAL = new Set(["CARD_NO_TEXT", "CARD_RECOGNITION_NOT_CONFIGURED"]);

/** 回答是 2xx，但认不出是这个请求的结果：和没有回应一样处理。 */
const UNRECOGNISED = { status: 0, code: "UNRECOGNISED_RESPONSE" } as const;

function field(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null
    ? (body as Record<string, unknown>)[name]
    : undefined;
}

type MeBody = {
  user_id: string;
  membership_epoch: string;
  team: { id: string };
  data_flow?: DataFlow;
};

// 每个请求都带 `owner`（内容的所有人）：`apiRequest` 在读令牌时比较，别的账号的会话一律不发（D1）。
export const queueApi: SyncApi = {
  async me(owner: string): Promise<MeInfo> {
    const body = (await apiRequest("/me", {}, { expectedUser: owner })) as MeBody;
    return {
      userId: body.user_id,
      epoch: body.membership_epoch,
      teamId: body.team.id,
      dataFlow: body.data_flow,
    };
  },
  async notesConversation(exhibitionId: string, owner: string, guard?: SendGuard): Promise<string> {
    const id = field(
      await apiRequest(
        `/exhibitions/${exhibitionId}/conversation`,
        {},
        { expectedUser: owner, beforeSend: guard },
      ),
      "id",
    );
    // 不核对的话会去请求 /conversations/undefined，服务器的 422 会被当成拒绝了这条内容。
    if (typeof id !== "string" || !id) throw UNRECOGNISED;
    return id;
  },
  async transcribe(
    conversationId: string,
    audio: Blob,
    owner: string,
    guard?: SendGuard,
  ): Promise<string> {
    const body = (await apiRequest(
      `/conversations/${conversationId}/transient-transcription`,
      { method: "POST", body: audio, headers: { "Content-Type": audio.type || "audio/webm" } },
      { timeoutMs: TRANSCRIBE_TIMEOUT_MS, expectedUser: owner, beforeSend: guard },
    )) as { status: string; original_text: string | null; error_code?: string };
    if (body.status !== "succeeded") {
      // 没认出文字：明确的失败（录音保留，“没认出文字”）。其余（超时、服务暂时不可用、没配置）
      // 是暂时的，按 503 处理：下一轮再试，到期补传时“这次不删”。
      const code = body.error_code ?? "TRANSCRIPTION_FAILED";
      throw { status: code === NO_SPEECH ? 422 : 503, code };
    }
    return body.original_text ?? "";
  },
  async recognizeCard(
    conversationId: string,
    photo: Blob,
    owner: string,
    guard?: SendGuard,
  ): Promise<string> {
    const body = (await apiRequest(
      `/conversations/${conversationId}/transient-card-recognition`,
      { method: "POST", body: photo, headers: { "Content-Type": photo.type } },
      { timeoutMs: CARD_TIMEOUT_MS, expectedUser: owner, beforeSend: guard },
    )) as { status: string; original_text: string | null; error_code?: string };
    if (body.status !== "succeeded") {
      const code = body.error_code ?? "CARD_RECOGNITION_UNAVAILABLE";
      throw { status: CARD_FINAL.has(code) ? 422 : 503, code };
    }
    return body.original_text ?? "";
  },
  async submit(conversationId, body, epoch, owner, guard) {
    const saved = await apiRequest(
      `/conversations/${conversationId}/messages`,
      { method: "POST", body: JSON.stringify(body) },
      {
        timeoutMs: SUBMIT_TIMEOUT_MS,
        membershipEpoch: epoch,
        expectedUser: owner,
        beforeSend: guard,
      },
    );
    // 服务器返回存下的记录，带着这条内容的编号；第一次提交和重复提交都一样。只有它对得上才能删手机上的副本。
    if (field(saved, "client_message_id") !== body.client_message_id) throw UNRECOGNISED;
    return saved;
  },
  async receipts(ids: string[], owner: string): Promise<string[]> {
    const accepted = field(
      await apiRequest(
        "/sync/receipts",
        { method: "POST", body: JSON.stringify({ client_ids: ids }) },
        { expectedUser: owner },
      ),
      "accepted",
    );
    // 认不出的回答不能当成“都没入库”。
    if (!Array.isArray(accepted)) throw UNRECOGNISED;
    return accepted as string[];
  },
};

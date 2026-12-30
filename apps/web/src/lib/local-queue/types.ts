/**
 * 手机本地待上传队列的数据形状（EA-08，技术提案第 2、3 节）。
 *
 * 一条“本机内容”= 一次录音或一条打字记录，从存下到上传成功（或被删除、被放弃）之间只存在这台手机上。
 * 它的 `id` 同时就是上传时的 `client_message_id`，也是服务器上那张回执的编号：一条内容一个编号，
 * 重试、补传、“立即同步”都用它，所以重发不会多出一条记录（EA-22）。
 *
 * .NET 类比：这些 type 相当于持久化到本地数据库的 DTO（record 类型）；IndexedDB 只存结构化克隆能
 * 复制的数据，所以这里没有类和方法，只有普通对象。
 */

export type CaptureKind = "voice" | "text" | "card";

/**
 * 存在库里的状态（提案 §3.1）。“上传中”只在内存里，不写库；“无法上传”和“已到期，等待上传”是
 * 叠加在上面的标记（`blocked`、`expiry`），因为它们各有独立的进入和退出规则。
 * - recording：只有边录边写的引擎（Chromium）有，第一块写进去后到“说完了”之前；
 * - saved：存下了、等上传（含上传暂时失败、还会再试）；
 * - transcribe_failed：转写或名片识别明确失败、没认出文字；录音或照片还在，等用户处理
 *   （录音“重新转写”“改为打字”，名片“重拍”“手动填写”）；
 * - rejected：服务器明确拒绝（epoch 以外的 4xx），标“无法上传”，不再自动试。
 */
export type ItemState = "recording" | "saved" | "transcribe_failed" | "rejected";

export type TranscribeFailure = "no_speech" | "failed" | "not_configured";

/** 新记的进待处理；在客户详情里“补充一条”的直接进这位客户的会话（PO Q4）。 */
export type ItemTarget =
  | { kind: "inbox" }
  | { kind: "lead"; leadId: string; conversationId: string; leadName: string | null };

/** 被移除成员的内容（存下时的 epoch 和现在的不同，或上传被 409/403 拒绝）。一旦设置不再清除。 */
export type Blocked = { reason: "epoch_mismatch" | "revoked"; rejoined: boolean };

/** 被明确拒绝时的原因（同步面板那一行的原因句，Designer Q6）。 */
export type RejectReason = "exhibition_deleted" | "lead_deleted" | "server";

export type LocalItem = {
  id: string;
  ownerUserId: string;
  teamId: string;
  /** 存下那一刻的团队名，只用于“无法上传”横幅和退出面板里的“X”。 */
  teamName: string;
  /** 存下那一刻 `/me` 的 epoch，上传时原样放进 `X-Membership-Epoch`（e664 第 4 点）。 */
  membershipEpoch: string;
  exhibitionId: string;
  exhibitionTimeZone: string;
  target: ItemTarget;
  captureKind: CaptureKind;
  captureGroupId: string | null;
  /** 第一次写入手机的 UTC 时刻（ISO，带 Z）。写入后不改：重试、编辑、转写、恢复都不改。 */
  firstSavedAt: string;
  /** 要提交的文字：打字是存下时写的，录音是转写成功后写回的。 */
  text: string | null;
  durationMs: number | null;
  mime: string | null;
  /** 录音或照片的二进制分成几块（每块一条 `chunks` 记录）；0 = 没有二进制（打字，或录音已转写删除）。 */
  chunkCount: number;
  state: ItemState;
  /**
   * 转写或识别失败的原因。no_speech：没认出文字（录音、名片都用）；not_configured：服务器没有配置名片识别。
   * 点了“重新转写”“重新识别”后（`state` 回到 saved）仍留着上一次的，得到文字才清掉。
   */
  transcribeFailure: TranscribeFailure | null;
  blocked: Blocked | null;
  rejectReason: RejectReason | null;
  /** 发出提交请求之前写 true；途中被关掉时，下次打开先按编号查回执（提案 §4.3）。 */
  maybeSent: boolean;
  /** 连续暂时失败的次数（同步面板“上传失败 3 次”）。 */
  attempts: number;
  lastFailure: { at: string; code: string; message?: string } | null;
  /** 到期补传查回执也没有结果：“已到期，等待上传”。 */
  expiry: "waiting" | null;
};

export type DeletedReason = "expired" | "hard_limit" | "unuploadable_expired" | "storage_lost";

/** 已删除的内容清单（提案 §7）：只记名称和时间，不存文字、录音、照片。 */
export type DeletedEntry = {
  itemId: string;
  ownerUserId: string;
  leadName: string | null;
  capturedAt: string;
  /** 记录时间按展会当地时间显示（Backlog UX 业务细则）。 */
  exhibitionTimeZone: string;
  captureKind: CaptureKind;
  deletedAt: string;
  reason: DeletedReason;
  notified: boolean;
};

/** 存下一条内容时需要的上下文：所属账号、团队、epoch、展会、目标。 */
export type CaptureContext = {
  ownerUserId: string;
  teamId: string;
  teamName: string;
  membershipEpoch: string;
  exhibitionId: string;
  exhibitionTimeZone: string;
  target: ItemTarget;
  /** 和一张名片一起记的（06-02 的两个按钮）：同一组，默认同一位客户。 */
  captureGroupId?: string | null;
};

/** 一个账号在这台手机上的数量（ea08b 第 1 点“待上传状态可订阅”）。 */
export type QueueCounts = {
  /** 能上传或还能变成能上传的（含正在录、转写失败）。 */
  pending: number;
  /** 被服务器明确拒绝的（标“无法上传”，退出和加入时算在“没上传的内容”里）。 */
  rejected: number;
  /** 被移除成员的内容。 */
  blocked: number;
  uploading: boolean;
};

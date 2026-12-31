/**
 * 同步和到期（技术提案 §4、§5；ea08c、ea08d、ea08e；架构师 Q12、Q16）。
 *
 * `SyncEngine.run()` 一轮做这些事，前提是有登录会话，且只处理**当前账号**的内容：
 * 1. 读 `/me`（拿当前 epoch 和团队；读到的数据去向交给 `onAccount`）。失败 → 这轮不上传，到期内容原样留着；
 * 2. 补查“可能已发出”的：`maybe_sent` 的内容每 200 个一批查回执，查到已入库就按成功删除；
 * 3. 比较 epoch：存下时的 epoch 和现在不同 → 标“无法上传”，不发上传请求；
 * 4. 到期的内容（满 7×24 小时）：本次打开每条只试一次补传（ea08d 第 7 点 + ea08e 更正）；
 * 5. 其余内容按首次保存时间从早到晚、一次一条上传：录音先转写、名片先识别（成功就删录音或照片），
 *    再提交 `POST /conversations/{会话}/messages`，头里带**存下时**的 epoch。
 *
 * `runExpiry()` 处理不需要网络的部分，对这台手机上**所有账号**的内容执行：30 天硬上限（登录页也执行）、
 * 别的账号登录时到期的内容直接删除。
 *
 * 一次提交、一个编号、一张回执（EA-22）：内容的 id 就是 `client_message_id`；重试、补传、“立即同步”
 * 都用它。没有回应、超时、5xx，或被网关、代理掐断（408、499）时按这个编号查回执，查到就是成功，绝不“猜”。
 *
 * 429（请求太频繁）只表示“等一会儿”：内容原样留在队列里，这一轮结束，这个账号等 `Retry-After` 秒后
 * 再试；不算失败次数，不标“无法上传”，不删除。
 *
 * 依赖都从构造函数注入（网络、时钟、当前账号），单元测试用假的实现，不碰真实网络。
 * .NET 类比：相当于一个注入了 HttpClient 抽象和 ISystemClock 的后台服务类，但只在页面开着时运行，
 * 没有后台计时器（手机浏览器会冻结后台页面）。
 */
import {
  deleteToList,
  getItem,
  listAllItems,
  listItems,
  markAttemptFailed,
  markBlocked,
  markRejected,
  markTranscribeFailed,
  notifyChanged,
  readAudio,
  removeUploaded,
  restoreFailedRetries,
  setExpiryWaiting,
  setMaybeSent,
  storeTranscript,
} from "./store";
import type { DataFlow } from "@/content/data-use-notice";
import { CARD_MAX_BYTES } from "../card-photo";
import { deleteAt, hardLimitAt, isUnuploadable, NEW_OPEN_AFTER_HIDDEN_MS } from "./time";
import type { LocalItem, RejectReason, TranscribeFailure } from "./types";

/** 网络错误的形状：`status` 0 = 没有回应或超时；`code` 是服务器错误码。与 `ApiError` 兼容。 */
export type SyncError = {
  status: number;
  code?: string;
  message?: string;
  /** 429 时服务器要求等待的秒数（`Retry-After`）；没有时不给。 */
  retryAfter?: number;
  /** 不是我们服务器对这条内容的明确拒绝（见 `ApiError.noVerdict`）；4xx 带着它时按没有明确结果处理。 */
  noVerdict?: boolean;
};

export type MeInfo = {
  userId: string;
  epoch: string;
  teamId: string;
  /** `/me` 里的数据去向（EA-17 验收 8）；旧服务器没有这一项时不给。引擎自己不用，只交给 `onAccount`。 */
  dataFlow?: DataFlow;
};

/** 同步需要的网络操作（真实实现见 `queue-api.ts`）。失败时抛 `SyncError` 形状的错误。 */
/**
 * 每个方法最后一个参数 `owner` 是这次请求要代表的账号（内容的所有人）：实现必须在读登录令牌的
 * 那一刻核对，会话已经是别的账号时什么都不发，抛 `{ status: 401, code: "ACCOUNT_CHANGED" }`（D1）。
 */
/**
 * 发出前的最后核对：实现必须在读完令牌之后、真正发请求之前调用它；返回 false 就什么都不发，
 * 抛 `{ status: 0, code: "CANCELLED" }`。返回 true 表示请求马上上线（引擎据此数“线上的请求”）。
 */
export type SendGuard = () => Promise<boolean>;

export type SyncApi = {
  me(owner: string): Promise<MeInfo>;
  /** 本人在这个展会的随手记会话 id（`GET /exhibitions/{id}/conversation`）。 */
  notesConversation(exhibitionId: string, owner: string, guard?: SendGuard): Promise<string>;
  /** 一次性转写，返回文字（可能为空）。 */
  transcribe(
    conversationId: string,
    audio: Blob,
    owner: string,
    guard?: SendGuard,
  ): Promise<string>;
  /** 一次性名片识别，返回照片上的文字（EA-09）；失败语义和 `transcribe` 相同。 */
  recognizeCard(
    conversationId: string,
    photo: Blob,
    owner: string,
    guard?: SendGuard,
  ): Promise<string>;
  /** 提交一条记录；`epoch` 放进 `X-Membership-Epoch`。 */
  submit(
    conversationId: string,
    body: {
      client_message_id: string;
      content: string;
      client_captured_at: string;
      capture_kind: string;
      capture_group_id: string | null;
    },
    epoch: string,
    owner: string,
    guard?: SendGuard,
  ): Promise<unknown>;
  /** 返回已入库的编号（最多 200 个一批，`POST /sync/receipts`）。 */
  receipts(ids: string[], owner: string): Promise<string[]>;
};

export type SyncDeps = {
  api: SyncApi;
  /** 当前登录的账号（没有会话时 null）。 */
  sessionUser: () => string | null;
  /**
   * 登录会话此刻真正属于谁（读 Supabase 的会话；同一浏览器的别的标签页换账号后，这里先变，
   * 页面的 `sessionUser` 后变）。回答到达后用它判断“账号是不是中途换了”。不给时用 `sessionUser`。
   */
  currentAccount?: () => Promise<string | null>;
  now?: () => number;
  /**
   * 这一轮读到了当前账号的 `/me`（已核对是同一个账号）。页面用它跟上数据去向：同步是按**现在**的
   * 配置把内容发出去的，页面上那份 `/me` 只在加载和回到前台时重读，会比它旧（EA-17 验收 8）。
   */
  onAccount?: (me: MeInfo) => void;
  /** 跨标签页的互斥（Web Locks）；没有时退回“只有可见的页面上传”。 */
  lock?: (work: () => Promise<void>) => Promise<boolean>;
};

const RECEIPT_BATCH = 200;
/** 同一条连续暂时失败后的等待（毫秒）：5 秒、30 秒、2 分钟，之后每 10 分钟。 */
const BACKOFF_MS = [5_000, 30_000, 120_000, 600_000];

/** 429 等待时间的上下限（毫秒）：`Retry-After` 至少按 1 秒、最多按 10 分钟算。 */
const LIMIT_WAIT_MIN_MS = 1_000;
const LIMIT_WAIT_MAX_MS = 600_000;

/** 第 `failures` 次（从 1 数）连续失败后等多久。外壳打开时读不到 `/me` 也用这一张表（EA-M1A-01）。 */
export function backoff(failures: number): number {
  return BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1];
}

/** 收到 429 后等多久：按 `Retry-After`（限制在上下限之间），没有给时按退避表。 */
export function limitWait(seconds: number | undefined, failures: number): number {
  return seconds === undefined
    ? backoff(failures)
    : Math.min(Math.max(seconds * 1000, LIMIT_WAIT_MIN_MS), LIMIT_WAIT_MAX_MS);
}

type Classified = "unclear" | "limited" | "auth" | "blocked" | "not_found" | "rejected";

/**
 * 网关或它前面的代理把请求掐断时给的状态码（EA-CLOUD-06，QA EA-QA-42 实测）：慢的上传被网关掐断，
 * 浏览器在 HTTP/1.1 上看到 499（或 504），第三方代理常回 408。它们不是服务器对这条内容的判断，
 * 只说明“这一次没传完”，所以和没有回应、5xx 归为一类：留在手机上，按退避自动再试。
 */
const CUT_BY_PROXY = new Set([408, 499]);

/** 和服务器的上限相同（后端 `MAX_AUDIO_BYTES`；照片见 `CARD_MAX_BYTES`）。 */
export const AUDIO_MAX_BYTES = 10 * 1024 * 1024;

/**
 * 录音或照片超过服务器的上限，传多少次都会被拒绝，所以不传（PO 2026-12-31，架构师同日书面通过：
 * https://github.com/zhaoyoushen/exposition-agent/pull/81#issuecomment-8259062136）。只等 413 不够：
 * HTTP/1.1 上网关常常直接断开，浏览器看不到状态码。正常内容到不了：3 分钟录音约 2.5 MB，照片存下前已压缩。
 */
function overUploadLimit(item: LocalItem, binary: Blob): boolean {
  return binary.size > (item.captureKind === "card" ? CARD_MAX_BYTES : AUDIO_MAX_BYTES);
}

/**
 * 把一次失败归类，调用方按类别决定“再试、等一会儿、结束这一轮、标无法上传、明确拒绝”。
 * 输入是 `SyncError` 形状的错误（其他东西按没有回应算）；没有副作用。
 * `unclear` = 没有明确结果：没有回应、超时、5xx，以及被网关或代理掐断的 408、499。
 * 不是我们服务器明确拒绝的 4xx 也是 `unclear`（`noVerdict`，PO 2026-12-31）：代理或防火墙的 403、404、407、
 * 425 网页说明不了服务器要不要这条内容；我们服务器的 `retryable` 4xx（409 RETRY）是请我们再试。
 * 其余 4xx（包括 413、422）仍是 `rejected`：服务器明确不要这条内容，再试也没有用。
 * 导出只为单元测试。
 */
export function classify(error: unknown): Classified {
  const e = error as Partial<SyncError> | null;
  // 账号换了、请求没发出：和 401 一样结束这一轮，内容原样不动（D1）。
  if (e?.code === "ACCOUNT_CHANGED" || e?.code === "CANCELLED") return "auth";
  const status = typeof e?.status === "number" ? e.status : 0;
  // 小于 400：2xx 却没认出回答（例如自动读 /me 得到登录页），也不是拒绝。
  if (status < 400 || status >= 500 || CUT_BY_PROXY.has(status)) return "unclear";
  if (status === 429) return "limited";
  if (status === 401) return "auth";
  if (e?.noVerdict) return "unclear";
  if (
    (status === 409 && e?.code === "MEMBERSHIP_EPOCH_MISMATCH") ||
    (status === 403 && e?.code === "TEAM_MEMBERSHIP_REVOKED")
  )
    return "blocked";
  if (status === 404) return "not_found";
  return "rejected";
}

function errorCode(error: unknown): string {
  const e = error as Partial<SyncError> | null;
  return e?.code ?? (typeof e?.status === "number" ? `HTTP_${e.status}` : "NETWORK");
}

/** 转写或识别被明确拒绝的原因；界面据此写“没认出文字”“转写失败”或“暂时用不了”。 */
function transcribeFailure(code: string | undefined): TranscribeFailure {
  if (code === "TRANSCRIPTION_INVALID_TEXT" || code === "CARD_NO_TEXT") return "no_speech";
  return code === "CARD_RECOGNITION_NOT_CONFIGURED" ? "not_configured" : "failed";
}

export type UploadOutcome =
  | "uploaded"
  | "blocked"
  | "rejected"
  | "transcribe_failed"
  | "unclear"
  | "limited"
  | "lost"
  | "auth";

export class SyncEngine {
  private readonly api: SyncApi;
  private readonly sessionUser: () => string | null;
  private readonly currentAccount: () => Promise<string | null>;
  private readonly now: () => number;
  private readonly onAccount?: SyncDeps["onAccount"];
  private readonly lock?: SyncDeps["lock"];
  /** 本次打开里补传过的到期内容（架构师 Q12：页面加载或后台满 10 分钟回来算一次新的打开）。 */
  private readonly triedThisOpen = new Set<string>();
  private readonly nextAttemptAt = new Map<string, number>();
  /**
   * 收到 429 的账号等到什么时候。限流按账号算，换一条内容也会得到同样的回答，所以整个账号一起等，
   * 不是只等那一条。`withoutHeader`：没给 `Retry-After` 的 429 连续几次（用退避表），传成功一条就清零。
   */
  private readonly limits = new Map<string, { until: number; withoutHeader: number }>();
  /**
   * 随手记会话 id，按“账号 + 展会”缓存（D1 同因，架构师）：只按展会缓存时，别的账号登录期间
   * 读到的会话 id 之后会被所有人拿来用，服务器回 404，内容就被错标成“无法上传”。
   */
  private readonly notesCache = new Map<string, string>();
  private current: Promise<void> | null = null;
  /** 每次 `stop()` 加一；一轮开始时记下（`roundGeneration`），之后变了就说明这一轮已经被叫停。 */
  private generation = 0;
  /** 已经通过发出前核对、还没有回答的请求数（`stop({ wait: false })` 只在它为 0 时不等）。 */
  private onWire = 0;
  private roundGeneration = 0;
  private stopped = false;
  private hiddenAt: number | null = null;
  /** 正在上传的那一条（30 天上限等它结束再处理，提案 §5.3）。 */
  inFlight: string | null = null;
  uploading = false;

  constructor(deps: SyncDeps) {
    this.api = deps.api;
    this.sessionUser = deps.sessionUser;
    this.currentAccount = deps.currentAccount ?? (async () => deps.sessionUser());
    this.now = deps.now ?? Date.now;
    this.onAccount = deps.onAccount;
    this.lock = deps.lock;
  }

  /** 页面变为隐藏时调用；变回可见时调用 `onVisible`，满 10 分钟就算一次新的打开。 */
  onHidden(): void {
    this.hiddenAt = this.now();
  }

  onVisible(): void {
    if (this.hiddenAt !== null && this.now() - this.hiddenAt >= NEW_OPEN_AFTER_HIDDEN_MS) {
      this.triedThisOpen.clear();
    }
    this.hiddenAt = null;
  }

  /** 最早一条退避结束的时刻（没有在退避的返回 null）：页面据此安排下一轮，让 5 秒、30 秒的退避真的生效。 */
  nextRetryAt(): number | null {
    const owner = this.sessionUser();
    if (owner && this.isLimited(owner)) return this.limits.get(owner)!.until;
    let earliest: number | null = null;
    for (const at of this.nextAttemptAt.values())
      if (at > this.now() && (earliest === null || at < earliest)) earliest = at;
    return earliest;
  }

  /**
   * 当前账号收到过 429，之后还没有传成功过一条。比 `isLimited` 宽：等满了、正在再试的那一会儿也算，
   * 界面的说明不会来回变。
   */
  waitingAfterLimit(): boolean {
    const owner = this.sessionUser();
    return owner !== null && this.limits.has(owner);
  }

  private isLimited(owner: string): boolean {
    return (this.limits.get(owner)?.until ?? 0) > this.now();
  }

  /** 收到 429：记下这个账号等到什么时候。调用方随后结束这一轮。 */
  private async limit(owner: string, error: unknown): Promise<void> {
    const seconds = (error as SyncError).retryAfter;
    const previous = this.limits.get(owner)?.withoutHeader ?? 0;
    const withoutHeader = seconds === undefined ? previous + 1 : previous;
    const wait = limitWait(seconds, withoutHeader);
    this.limits.set(owner, { until: this.now() + wait, withoutHeader });
    await restoreFailedRetries(owner);
    notifyChanged(); // 等待不写进内容，页面靠这一次通知知道
  }

  /** 新的一次打开（测试和页面加载时用）。 */
  newOpen(): void {
    this.triedThisOpen.clear();
  }

  /**
   * 跑一轮同步。`manual`：用户点了“立即同步”——退避清零，对“已到期，等待上传”再试一次（PR #27）。
   * 已经在跑时返回同一个 Promise（单次只有一轮）。
   */
  run(options: { manual?: boolean } = {}): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (options.manual) {
      this.nextAttemptAt.clear();
      for (const limit of this.limits.values()) limit.until = 0;
    }
    if (this.current) return this.current;
    const work = async () => {
      if (this.lock) await this.lock(() => this.round(options.manual === true));
      else await this.round(options.manual === true);
    };
    this.current = work().finally(() => {
      this.current = null;
      this.setUploading(false);
    });
    return this.current;
  }

  /**
   * 停止同步，**等**正在进行的一轮结束（不中止请求：中止后服务器可能已经提交，结果反而不明确），
   * 返回时没有请求在路上（ea08b 第 2 点）。之后 `resume()` 才会再跑。
   */
  async stop(options: { wait?: boolean } = {}): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    // `wait: false`（PO 2026-12-24）：只在令牌**不可能**刷新时用（明知离线、存着的令牌已过期或在 90 秒余量内）。
    // 这时进行中的一轮卡在 auth-js 刷新令牌的退避重试里（约 25 秒），拿到令牌之前发不出任何请求，所以不等它。
    // 为了让它之后也不会上传：每次停止都换一“代”，进行中的一轮在每个请求之前核对代没变、这条内容还在手机上
    // （`cancelledFor`），否则什么都不发就结束。
    // 线上还有请求（发出时令牌还能用，回答还没到）：照旧等，不能按“发不出去”处理。
    if (options.wait === false && this.onWire === 0) return;
    await this.current?.catch(() => undefined);
  }

  /** 等正在进行的一轮结束（没有就立即返回）；不停止同步。 */
  async idle(): Promise<void> {
    await this.current?.catch(() => undefined);
  }

  resume(): void {
    this.stopped = false;
  }

  private setUploading(value: boolean): void {
    if (this.uploading !== value) {
      this.uploading = value;
      notifyChanged();
    }
  }

  /** 这一轮被叫停了（停止过，哪怕之后又 `resume()`）。 */
  private cancelled(): boolean {
    return this.stopped || this.generation !== this.roundGeneration;
  }

  /**
   * 带着发出前核对调用一个请求（架构师审阅 568232d）：核对放在读完令牌之后、`fetch` 之前（`beforeSend`），
   * 所以在等令牌（auth-js 刷新重试）期间被叫停、内容被放弃，请求也不会发出。通过核对的请求计入 `onWire`。
   */
  private async guarded<T>(item: LocalItem, call: (guard: SendGuard) => Promise<T>): Promise<T> {
    let sent = false;
    try {
      return await call(async () => {
        if (await this.cancelledFor(item)) return false;
        sent = true;
        this.onWire += 1;
        return true;
      });
    } finally {
      if (sent) this.onWire -= 1;
    }
  }

  /** 发请求之前：这一轮被叫停了，或这条内容已经不在手机上（放弃了），就什么都不发。 */
  private async cancelledFor(item: LocalItem): Promise<boolean> {
    if (this.cancelled()) return true;
    return (await getItem(item.id).catch(() => null)) === null;
  }

  private async round(manual: boolean): Promise<void> {
    this.roundGeneration = this.generation;
    const owner = this.sessionUser();
    if (!owner) return;
    // 这台手机上没有这个账号的内容：什么都不做，也不读 /me（/me 会给还没有团队的人建个人团队，
    // 邀请页不能因为同步而多出一个团队，EA-03b 第 30 条）。
    if ((await listItems(owner)).length === 0) return;
    // 还在等 429 的时间：什么都不发（到期的内容也不动，最多晚 10 分钟处理）。
    if (this.isLimited(owner)) return restoreFailedRetries(owner);
    let me: MeInfo | null = null;
    try {
      me = await this.api.me(owner);
    } catch (error) {
      // 账号换了（别的标签页换成别人登录，ACCOUNT_CHANGED）：这一轮结束，什么都不删、不标；
      // 到期内容按提案 5.1 第 2 行由到期检查（`runExpiry`，在 B 的页面上）处理。
      // 其他失败（没网、令牌过期读不到会话、被掐断、5xx）me = null：这一轮不上传，到期内容也不删——
      // 读不到 `/me` 说明不了服务器收不收它（PO 2026-12-31，取代 R1；提案 5.2 第 2 步）。
      if ((error as Partial<SyncError> | null)?.code === "ACCOUNT_CHANGED") return;
      // 429：记下这个账号要等多久，这一轮结束。
      if (classify(error) === "limited") return this.limit(owner, error);
    }
    if (me && me.userId !== owner) return; // 账号刚换过：这一轮作废。
    if (me) {
      // 先告诉页面再上传：这一轮接下来的转写和提交用的就是这份配置。
      this.onAccount?.(me);
      if (!(await this.reconcileReceipts(owner))) return;
      await this.compareEpochs(owner, me);
    }
    await this.handleExpired(owner, me, manual);
    if (!me || this.isLimited(owner)) return;
    const items = await listItems(owner);
    for (const item of items) {
      if (this.cancelled() || this.sessionUser() !== owner) return;
      if (!this.uploadable(item, manual)) continue;
      const outcome = await this.uploadOne(item);
      if (outcome === "auth" || outcome === "limited") return;
    }
  }

  private uploadable(item: LocalItem, manual: boolean): boolean {
    if (item.state !== "saved" || item.blocked || item.maybeSent) return false;
    if (this.now() >= deleteAt(item)) return false; // 到期的走补传
    if (!manual && (this.nextAttemptAt.get(item.id) ?? 0) > this.now()) return false;
    return true;
  }

  /** 第 2 步：按编号补查“可能已发出”的内容。查询失败返回 false：这轮不再上传。 */
  private async reconcileReceipts(owner: string): Promise<boolean> {
    const pending = (await listItems(owner)).filter((item) => item.maybeSent);
    for (let start = 0; start < pending.length; start += RECEIPT_BATCH) {
      const batch = pending.slice(start, start + RECEIPT_BATCH);
      let accepted: Set<string>;
      try {
        accepted = new Set(
          await this.api.receipts(
            batch.map((item) => item.id),
            owner,
          ),
        );
      } catch (error) {
        if (classify(error) === "limited") await this.limit(owner, error);
        return false;
      }
      for (const item of batch) {
        // 查到就是已经进了当时的团队（回执和业务行同一事务写入）——即使现在是“无法上传”也算成功。
        if (accepted.has(item.id)) await removeUploaded(item.id);
        else await setMaybeSent(item.id, false);
      }
    }
    return true;
  }

  /** 第 3 步：存下时的 epoch 和现在不同 → 无法上传（被移除，或被移除后又重新加入）。 */
  private async compareEpochs(owner: string, me: MeInfo): Promise<void> {
    for (const item of await listItems(owner)) {
      if (item.blocked || item.membershipEpoch === me.epoch) continue;
      await markBlocked(item.id, { reason: "epoch_mismatch", rejoined: item.teamId === me.teamId });
    }
  }

  /**
   * 第 4 步：本账号到期（满 7 天、未满 30 天）的内容（ea08d 第 7 点、ea08e 更正）：
   * - 无法上传的：不补传，直接删除并记清单；
   * - `/me` 读不到（没网、登录过期、被掐断、暂时失败）：这一轮跳过，不删，也不算试过，下一轮再定；
   * - 否则本次打开只试一次补传：成功按成功；明确被拒删除；没有明确结果查回执，查到按成功，
   *   其余（没入库，或查询本身没结果）→ 这次不删，标“已到期，等待上传”，下次打开重走。
   * 没网、掐断和暂时失败永远不是删除的理由（PO 2026-12-31，EA-CLOUD-06）；30 天硬上限在 `runExpiry`，照旧。
   */
  private async handleExpired(owner: string, me: MeInfo | null, manual: boolean): Promise<void> {
    const now = this.now();
    const expired = (await listItems(owner)).filter(
      (item) => now >= deleteAt(item) && now < hardLimitAt(item) && item.state !== "recording",
    );
    for (const item of expired) {
      if (this.cancelled() || this.sessionUser() !== owner) return;
      if (isUnuploadable(item)) {
        await deleteToList(item.id, "unuploadable_expired", this.now());
        continue;
      }
      if (!me) continue;
      const again = manual && item.expiry === "waiting";
      if (this.triedThisOpen.has(item.id) && !again) continue;
      this.triedThisOpen.add(item.id);
      const latest = (await listItems(owner)).find((row) => row.id === item.id);
      if (!latest) continue;
      if (latest.blocked) {
        await deleteToList(item.id, "unuploadable_expired", this.now());
        continue;
      }
      const outcome = await this.uploadOne(latest, { expired: true });
      if (outcome === "blocked" || outcome === "rejected" || outcome === "transcribe_failed") {
        await deleteToList(
          item.id,
          outcome === "blocked" ? "unuploadable_expired" : "expired",
          this.now(),
        );
      }
      if (outcome === "auth" || outcome === "limited") return;
    }
  }

  /**
   * 上传一条（第 5 步）。`expired`：到期补传——没有明确结果时查一次回执决定删不删（由调用方处理
   * 其余结果）。返回结果，调用方据此决定是否继续。
   */
  async uploadOne(item: LocalItem, options: { expired?: boolean } = {}): Promise<UploadOutcome> {
    this.inFlight = item.id;
    this.setUploading(true);
    notifyChanged();
    try {
      const outcome = await this.upload(item, options.expired === true);
      if (outcome === "uploaded") this.limits.delete(item.ownerUserId);
      return outcome;
    } finally {
      this.inFlight = null;
      notifyChanged();
    }
  }

  private async conversationFor(item: LocalItem): Promise<string> {
    if (item.target.kind === "lead") return item.target.conversationId;
    const key = `${item.ownerUserId}:${item.exhibitionId}`;
    const cached = this.notesCache.get(key);
    if (cached) return cached;
    const id = await this.guarded(item, (guard) =>
      this.api.notesConversation(item.exhibitionId, item.ownerUserId, guard),
    );
    // 回答到达时账号已经换了：这个 id 不可信，不缓存（这一轮随后会结束）。
    if ((await this.currentAccount()) === item.ownerUserId) this.notesCache.set(key, id);
    return id;
  }

  /**
   * 404 时分清是展会被删还是客户被删（架构师 Q16，服务器不改）：用存下的 exhibition_id 读一次
   * 展会会话，404 → 展会已被删除；其他明确结果 → 客户已被删除；读不清 → null（保留到下一轮）；
   * 429 → 原样抛出，由 `refused` 按限流处理。
   */
  private async deletedReason(item: LocalItem): Promise<RejectReason | null> {
    if (item.target.kind === "inbox") return "exhibition_deleted";
    try {
      await this.api.notesConversation(item.exhibitionId, item.ownerUserId);
      return "lead_deleted";
    } catch (error) {
      const kind = classify(error);
      if (kind === "not_found") return "exhibition_deleted";
      if (kind === "limited") throw error;
      if (kind === "unclear") return null;
      return "lead_deleted";
    }
  }

  private async temporaryFailure(item: LocalItem, code: string): Promise<UploadOutcome> {
    const attempts = item.attempts + 1;
    this.nextAttemptAt.set(item.id, this.now() + backoff(attempts));
    await markAttemptFailed(item.id, code);
    return "unclear";
  }

  /**
   * 回答到达时，登录会话还是不是这条内容的所有人。不是：请求期间账号换了，这个回答不能用来改内容
   * 的状态（409/403 不能标“无法上传”，404 不能标“被删除”）——按“没有明确结果”处理，这一轮结束，
   * 等所有人下次登录时按编号查回执定结果（D1 的兜底，架构师）。
   */
  private async stillOwner(item: LocalItem): Promise<boolean> {
    return (await this.currentAccount().catch(() => null)) === item.ownerUserId;
  }

  private async refused(item: LocalItem, error: unknown, expired: boolean): Promise<UploadOutcome> {
    const kind = classify(error);
    if (kind === "auth") return "auth";
    if (!(await this.stillOwner(item))) return "auth";
    if (kind === "limited") {
      await this.limit(item.ownerUserId, error);
      if (expired) {
        // 到期补传碰到 429 不算试过：这次不删，等满后在同一次打开里再试。
        this.triedThisOpen.delete(item.id);
        await setExpiryWaiting(item.id);
      }
      return "limited";
    }
    if (kind === "blocked") {
      await markBlocked(item.id, {
        reason:
          (error as SyncError).code === "TEAM_MEMBERSHIP_REVOKED" ? "revoked" : "epoch_mismatch",
        rejoined: false,
      });
      return "blocked";
    }
    if (kind === "not_found") {
      let reason: RejectReason | null;
      try {
        reason = await this.deletedReason(item);
      } catch (limited) {
        return this.refused(item, limited, expired);
      }
      if (reason === null) return this.temporaryFailure(item, errorCode(error));
      if (!expired) await markRejected(item.id, reason, errorCode(error));
      return "rejected";
    }
    if (!expired)
      await markRejected(item.id, "server", errorCode(error), (error as SyncError).message);
    return "rejected";
  }

  private async upload(item: LocalItem, expired: boolean): Promise<UploadOutcome> {
    if (await this.cancelledFor(item)) return "auth";
    let conversationId: string;
    try {
      conversationId = await this.conversationFor(item);
    } catch (error) {
      if (!(await this.stillOwner(item))) return "auth";
      if (classify(error) === "unclear") {
        if (expired) await setExpiryWaiting(item.id);
        return expired ? "unclear" : this.temporaryFailure(item, errorCode(error));
      }
      return this.refused(item, error, expired);
    }

    let text = item.text;
    if (item.captureKind !== "text" && text === null) {
      const binary = await readAudio(item);
      if (!binary) {
        await deleteToList(item.id, "storage_lost", this.now());
        return "lost";
      }
      if (overUploadLimit(item, binary)) {
        // 和服务器回 413 一样处理，只是不用真的传：没到期标“转写失败”“识别失败”，到期由调用方删除并记清单。
        if (!expired) await markTranscribeFailed(item.id, "failed");
        return "transcribe_failed";
      }
      if (await this.cancelledFor(item)) return "auth";
      try {
        text = await this.guarded(item, (guard) =>
          item.captureKind === "card"
            ? this.api.recognizeCard(conversationId, binary, item.ownerUserId, guard)
            : this.api.transcribe(conversationId, binary, item.ownerUserId, guard),
        );
      } catch (error) {
        if (!(await this.stillOwner(item))) return "auth"; // 账号中途换了：录音原样保留
        const kind = classify(error);
        if (kind === "unclear") {
          // 转写没有副作用，不用查回执；到期补传时“这次不删”（提案 §5.2 末尾）。
          if (expired) await setExpiryWaiting(item.id);
          return expired ? "unclear" : this.temporaryFailure(item, errorCode(error));
        }
        if (kind === "rejected") {
          const failure = transcribeFailure((error as SyncError).code);
          if (expired && failure === "not_configured") {
            // 服务器没有配置名片识别：是服务器那边的问题，不是对这张照片的判断，不能因此删除
            // （PO 2026-12-31）。照片留着，下次打开再试，最晚到 30 天。
            await setExpiryWaiting(item.id);
            return "unclear";
          }
          if (!expired) await markTranscribeFailed(item.id, failure);
          return "transcribe_failed";
        }
        return this.refused(item, error, expired);
      }
      // 空文字或只有空白（没认出文字）不算转写成功：录音保留（PO D11）。
      if (!text.trim()) {
        if (!expired) await markTranscribeFailed(item.id, "no_speech");
        return "transcribe_failed";
      }
      if (await this.cancelledFor(item)) return "auth";
      await storeTranscript(item.id, text);
    }
    if (text === null) return "unclear";

    // 提交前最后核对一次：放弃之后，进行中的一轮绝不能把已放弃的内容传上去。
    if (await this.cancelledFor(item)) return "auth";
    await setMaybeSent(item.id, true);
    try {
      const content = text;
      await this.guarded(item, (guard) =>
        this.api.submit(
          conversationId,
          {
            client_message_id: item.id,
            content,
            client_captured_at: item.firstSavedAt,
            capture_kind: item.captureKind,
            capture_group_id: item.captureGroupId,
          },
          item.membershipEpoch,
          item.ownerUserId,
          guard,
        ),
      );
    } catch (error) {
      const code = (error as SyncError).code;
      if (code === "ACCOUNT_CHANGED" || code === "CANCELLED") {
        // 读令牌时账号已经换了，或等令牌期间这一轮被叫停、内容被放弃：什么都没发。去掉“可能已发出”，
        // 不查回执、不退避，这一轮结束。
        await setMaybeSent(item.id, false).catch(() => undefined);
        return "auth";
      }
      // 回答到达时账号已经换了：结果按“不明确”，保留“可能已发出”，所有人下次登录时第 2 步查回执。
      if (!(await this.stillOwner(item))) return "auth";
      if (classify(error) !== "unclear") {
        await setMaybeSent(item.id, false);
        return this.refused(item, error, expired);
      }
      return this.afterUnclearSubmit(item, error, expired);
    }
    await removeUploaded(item.id);
    this.nextAttemptAt.delete(item.id);
    return "uploaded";
  }

  /** 提交没有明确结果：立刻按编号查一次回执。 */
  private async afterUnclearSubmit(
    item: LocalItem,
    error: unknown,
    expired: boolean,
  ): Promise<UploadOutcome> {
    let accepted: string[];
    try {
      accepted = await this.api.receipts([item.id], item.ownerUserId);
    } catch (receiptError) {
      if (!(await this.stillOwner(item))) return "auth"; // 账号换了：保持 maybe_sent，原样留着
      if (classify(receiptError) === "limited") return this.refused(item, receiptError, expired);
      // 查询也没有结果：保持 maybe_sent，下一轮第 2 步再查；到期补传时这次不删。
      if (expired) await setExpiryWaiting(item.id);
      else await this.temporaryFailure(item, errorCode(error));
      return "unclear";
    }
    if (accepted.includes(item.id)) {
      await removeUploaded(item.id);
      return "uploaded";
    }
    await setMaybeSent(item.id, false);
    if (expired) {
      // “没入库”只说明这一次没传到，不是服务器不要它（PO 2026-12-31）：文字已经存下，不删，
      // 下次打开或“立即同步”时用同一个编号再提交，不用重新转写。
      await setExpiryWaiting(item.id);
      return "unclear";
    }
    return this.temporaryFailure(item, errorCode(error));
  }

  /**
   * 不需要网络的到期处理，对本机所有账号执行（ea08d 第 9 点、ea08e、owner 30 天）：
   * - 满 30 天：一律删除并记进所属账号的清单（登录页也执行；正在上传的那条等它结束）；
   * - 有人登录、内容属于别的账号、已满 7 天：直接删除，不补传，告知等所属账号登录时显示；
   * - 没有人登录（`sessionUser` 为 null）：只做 30 天。
   * 所属账号登录着的到期内容由 `run()` 的补传处理（要网络）。
   */
  async runExpiry(): Promise<void> {
    const session = this.sessionUser();
    const now = this.now();
    for (const item of await listAllItems()) {
      if (item.id === this.inFlight || item.state === "recording") continue;
      if (now >= hardLimitAt(item)) {
        await deleteToList(item.id, "hard_limit", now);
      } else if (session && item.ownerUserId !== session && now >= deleteAt(item)) {
        await deleteToList(item.id, isUnuploadable(item) ? "unuploadable_expired" : "expired", now);
      }
    }
  }
}

/** Web Locks 互斥：拿不到锁（别的标签页在上传）时这一轮跳过，返回 false。 */
export function webLock(name = "ea-sync"): SyncDeps["lock"] | undefined {
  if (typeof navigator === "undefined" || !("locks" in navigator)) return undefined;
  return async (work) => {
    let ran = false;
    await navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      ran = true;
      await work();
    });
    return ran;
  };
}

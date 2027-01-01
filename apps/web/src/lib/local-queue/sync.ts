/**
 * 同步和到期（技术提案 §4、§5；ea08c、ea08d、ea08e；架构师 Q12、Q16）。
 *
 * `SyncEngine.run()` 一轮做这些事，前提是有登录会话，且只处理**当前账号**的内容：
 * 1. 读 `/me`（拿当前 epoch 和团队；读到的数据去向交给 `onAccount`）。失败 → 这轮不上传，到期内容原样留着；
 * 2. 补查“可能已发出”的：`maybe_sent` 的内容每 200 个一批查回执，查到已入库就按成功删除。一轮只查一次；
 *    没有结果时只有这些内容这轮不动，其他的照常上传；
 * 3. 比较 epoch：存下时的 epoch 和现在不同 → 标“无法上传”，不发上传请求（还不知道入没入库的先不比较）；
 * 4. 没到期的内容按首次保存时间从早到晚、一次一条上传：录音先转写、名片先识别（成功就删录音或照片），
 *    再提交 `POST /conversations/{会话}/messages`，头里带**存下时**的 epoch；
 * 5. 没到期的都轮过了，才补传到期的内容（满 7×24 小时）：一轮里每条只试一次；没有明确结果的，页面开着时按
 *    和普通内容同一张退避表自己再试（5 秒、30 秒、2 分钟、之后每 10 分钟，EA-M1A-03）。
 *
 * 每传完一条都重新读一次手机上的内容再挑下一条（EA-M1A-02）：上传途中新存下的，上一条一结束就接着传，
 * 也排在还没轮到的到期内容前面。只有同一位客户、同一组名片里更早的那一条不能越过（`nextItem`）。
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
 * “立即同步”、恢复联网、对一条内容点“重新转写”等，都是“现在就试”（`TryNow`）：结束退避的等待，但不清失败次数。
 * 正在跑一轮时先记下，这一轮结束后再补一轮。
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
  /**
   * `sessionUser` 只是手机上存着的登录，还没有确认有效（本机账号，ADR 0020），或者刚被明确拒绝。这时别的
   * 账号满 7 天的内容先不删：如果随后确认登录失效，就是“没有人登录”，本来不该删。晚删没有损失，删了找不回来。
   */
  loginUnconfirmed?: () => boolean;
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

/** 登录存在手机上、这时换不了新的，请求没有发出（`api-client.ts` 的同名错误码，EA-M1A-04）。 */
function sessionUnreachable(error: unknown): boolean {
  return (error as Partial<SyncError> | null)?.code === "SESSION_UNREACHABLE";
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
  // 登录还没恢复也一样：换一条内容结果相同，不用逐条去等。
  if (e?.code === "ACCOUNT_CHANGED" || e?.code === "CANCELLED" || sessionUnreachable(e))
    return "auth";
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
  | "replaced"
  | "auth";

/** 这两条要按存下的先后上传：补充给同一位客户，或和同一张名片一起记的。 */
function keepsOrder(a: LocalItem, b: LocalItem): boolean {
  if (a.captureGroupId !== null && a.captureGroupId === b.captureGroupId) return true;
  return (
    a.target.kind === "lead" &&
    b.target.kind === "lead" &&
    a.target.conversationId === b.target.conversationId
  );
}

/** 一轮里做过什么、谁已经轮过（`round()` 开始时新建，重新走一遍时接着用）。 */
type Turns = {
  /** 这一轮已经查过回执。重新走一遍时不再查：查询没有回应时每次要等 8 秒，新内容会一直轮不到。 */
  receiptsAsked: boolean;
  /** 没到期、这一轮已经试过的；每补传一条到期的就清空一次。 */
  attempted: Set<string>;
  /** 到期、这一轮已经补传过的。 */
  retried: Set<string>;
};

/**
 * 现在就试，不等退避。`all`：所有内容（“立即同步”、恢复联网）；`items`：只有这几条（“重新转写”“重新识别”
 * “改为打字”）；`limits`：429 的等待也结束，只有“立即同步”这样做——恢复联网不能说明服务器不忙了。
 */
type TryNow = { all: boolean; limits: boolean; items: Set<string> };

export type RunOptions = {
  /** 用户点了“立即同步”。 */
  manual?: boolean;
  /** 刚恢复联网。 */
  online?: boolean;
  /** 用户刚对这一条点了“重新转写”“重新识别”或“改为打字”。 */
  item?: string;
};

/** 补传没有明确结果的到期内容：本次打开里连续失败几次、什么时候再试。只在内存里，每个标签页各记各的。 */
type ExpiredRetry = { failures: number; at: number };

/** 几条到期内容的等待在这么短的时间里先后结束时，等最后一条满了一起试：胶囊只变一次，`/me` 只读一次。 */
const GROUP_MS = 1_000;

export class SyncEngine {
  private readonly api: SyncApi;
  private readonly sessionUser: () => string | null;
  private readonly currentAccount: () => Promise<string | null>;
  private readonly loginUnconfirmed: () => boolean;
  private readonly now: () => number;
  private readonly onAccount?: SyncDeps["onAccount"];
  private readonly lock?: SyncDeps["lock"];
  /**
   * 本次打开里补传失败过的到期内容（架构师 Q12：页面加载或后台满 10 分钟回来算一次新的打开，从头算起）。
   * 和 `nextAttemptAt` 分开：到期以前的失败不推迟第一次补传，补传失败也不增加界面上的“上传失败 N 次”。
   */
  private readonly expiredRetries = new Map<string, ExpiredRetry>();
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
  /** 最近一次读清单之后又有人要求同步（多半是刚存下新内容）：这一轮结束后马上再跑一轮，不等每分钟的检查。 */
  private again = false;
  /**
   * 正在跑一轮时来的“现在就试”。和 `again` 分开：`again` 在每次重读清单时清掉，而这一轮里试过的不会再轮到，
   * 合在一起就丢了——例如断网时挂住的请求，要等恢复联网以后才失败，又记下最多 10 分钟的等待。
   */
  private tryNow: TryNow | null = null;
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
  /** 这一轮已经轮到过还没试过的到期内容（首页横幅“正在试着上传”从这时显示到它们都试过或这一轮结束）。 */
  catchingUp = false;

  constructor(deps: SyncDeps) {
    this.api = deps.api;
    this.sessionUser = deps.sessionUser;
    this.currentAccount = deps.currentAccount ?? (async () => deps.sessionUser());
    this.loginUnconfirmed = deps.loginUnconfirmed ?? (() => false);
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
      this.expiredRetries.clear();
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
    const expired = [...this.expiredRetries.values()]
      .map((retry) => retry.at)
      .filter((at) => at > this.now());
    if (expired.length === 0) return earliest;
    const first = Math.min(...expired);
    const together = Math.max(...expired.filter((at) => at <= first + GROUP_MS));
    return earliest === null ? together : Math.min(earliest, together);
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
    this.expiredRetries.clear();
  }

  /**
   * 跑一轮同步。已经在跑时返回同一个 Promise（同一时间只有一轮），并记下 `again`：进行中的一轮可能已经读过
   * 最后一次清单，看不到刚存下的内容，结束后要再跑一轮。Promise 等到补跑的也结束才完成。
   * 带着选项（见 `RunOptions`）就是“现在就试”：没在跑时马上结束等待；正在跑时记进 `tryNow`，这一轮结束后
   * 再结束等待、补跑一轮，来几次都只补一轮。
   */
  run(options: RunOptions = {}): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const all = options.manual === true || options.online === true;
    const request: TryNow | null =
      all || options.item !== undefined
        ? {
            all,
            limits: options.manual === true,
            items: new Set(options.item === undefined ? [] : [options.item]),
          }
        : null;
    if (this.current) {
      if (!request) this.again = true;
      else if (!this.tryNow) this.tryNow = request;
      else {
        this.tryNow.all ||= request.all;
        this.tryNow.limits ||= request.limits;
        for (const id of request.items) this.tryNow.items.add(id);
      }
      return this.current;
    }
    if (request) this.endWaits(request);
    const work = async () => {
      try {
        do {
          this.again = false;
          const owner = this.sessionUser();
          const round = () => this.round();
          if (this.lock) await this.lock(round);
          else await round();
          if (this.tryNow) await this.takeTryNow(owner);
        } while (this.again && !this.stopped);
      } finally {
        // 和上面的判断在同一段同步代码里：中间没有 await，不会有请求落在“判断完、还没清空”之间。
        this.current = null;
        this.tryNow = null;
        this.setUploading(false);
      }
    };
    this.current = work();
    return this.current;
  }

  /** 一轮结束后处理途中来的“现在就试”：结束等待，再跑一轮。途中换了账号就算了。 */
  private async takeTryNow(owner: string | null): Promise<void> {
    // 读不到登录（null）不是换了账号：等待照样结束，登录恢复后的那一轮就能马上试。
    const account = await this.currentAccount().catch(() => null);
    const request = this.tryNow;
    this.tryNow = null;
    if (!request || (!request.all && request.items.size === 0)) return;
    if (this.sessionUser() !== owner || (account !== null && account !== owner)) return;
    this.endWaits(request);
    this.again = true;
  }

  /** 结束退避的等待。失败次数不清：再失败就等下一级，不从 5 秒重新开始。 */
  private endWaits(request: TryNow): void {
    if (request.all) {
      this.nextAttemptAt.clear();
      for (const retry of this.expiredRetries.values()) retry.at = 0;
    }
    for (const id of request.items) {
      this.nextAttemptAt.delete(id);
      const retry = this.expiredRetries.get(id);
      if (retry) retry.at = 0;
    }
    if (request.limits) for (const limit of this.limits.values()) limit.until = 0;
  }

  /**
   * 停止同步，**等**正在进行的一轮结束（不中止请求：中止后服务器可能已经提交，结果反而不明确），
   * 返回时没有请求在路上（ea08b 第 2 点）。之后 `resume()` 才会再跑。
   */
  async stop(options: { wait?: boolean } = {}): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    this.tryNow = null; // 停止以前要求的“现在就试”不补跑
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

  private async round(): Promise<void> {
    this.roundGeneration = this.generation;
    const owner = this.sessionUser();
    if (!owner) return;
    const turns: Turns = {
      receiptsAsked: false,
      attempted: new Set(),
      retried: new Set(),
    };
    try {
      while (await this.pass(owner, turns));
    } finally {
      // 试完了，或没网、登录过期、429、换账号提前结束了：横幅马上收起。
      if (this.catchingUp) {
        this.catchingUp = false;
        notifyChanged();
      }
    }
  }

  /**
   * 第 1 到 5 步走一遍。返回 true：接下来该传的一条不在读 `/me` 之前的那份清单里，要从读 `/me` 重新走一遍——
   * 它的 epoch 可能比这次读到的新（刚被移除又重新加入），拿旧的比较会错标“无法上传”；页面也要按现在的
   * 配置更新数据去向（EA-17）。和单独为它跑一轮一样，只是不用等。
   */
  private async pass(owner: string, turns: Turns): Promise<boolean> {
    // 这台手机上没有这个账号的内容：什么都不做，也不读 /me（/me 会给还没有团队的人建个人团队，
    // 邀请页不能因为同步而多出一个团队，EA-03b 第 30 条）。
    const before = new Set((await listItems(owner)).map((item) => item.id));
    // 不在手机上了（查回执查到、别的标签页传完、放弃）：不再为它安排下一轮。
    for (const id of this.expiredRetries.keys())
      if (!before.has(id)) this.expiredRetries.delete(id);
    if (before.size === 0) return false;
    // 还在等 429 的时间：什么都不发（到期的内容也不动，最多晚 10 分钟处理）。
    if (this.isLimited(owner)) {
      await restoreFailedRetries(owner);
      return false;
    }
    let me: MeInfo | null = null;
    try {
      me = await this.api.me(owner);
    } catch (error) {
      // 账号换了（别的标签页换成别人登录，ACCOUNT_CHANGED）：这一轮结束，什么都不删、不标；
      // 到期内容按提案 5.1 第 2 行由到期检查（`runExpiry`，在 B 的页面上）处理。
      // 其他失败（没网、令牌过期读不到会话、被掐断、5xx）me = null：这一轮不上传，到期内容也不删——
      // 读不到 `/me` 说明不了服务器收不收它（PO 2026-12-31，取代 R1；提案 5.2 第 2 步）。
      if ((error as Partial<SyncError> | null)?.code === "ACCOUNT_CHANGED") return false;
      // 429：记下这个账号要等多久，这一轮结束。
      if (classify(error) === "limited") {
        await this.limit(owner, error);
        return false;
      }
    }
    if (me && me.userId !== owner) return false; // 账号刚换过：这一轮作废。
    if (!me) {
      // “无法上传”的到期删除不需要网络，照常执行；其余的等下一轮。
      await this.deleteUnuploadable(owner, await listItems(owner));
      return false;
    }
    // 先告诉页面再上传：接下来的转写和提交用的就是这份配置。
    this.onAccount?.(me);
    if (!turns.receiptsAsked) {
      turns.receiptsAsked = true;
      if (!(await this.reconcileReceipts(owner))) return false;
    }
    const compared = await this.compareEpochs(owner, me, before);
    for (;;) {
      // 这一轮已经作废：不清 `again`，叫停以后（或换账号以后）再来的要求留给下一轮。
      if (this.cancelled() || this.sessionUser() !== owner) return false;
      this.again = false; // 到这里为止存下的，下面这次都读得到
      const items = await listItems(owner);
      // “无法上传”的到期删除不排在上传后面：每次挑下一条之前先删（Designer 3-A）。
      await this.deleteUnuploadable(owner, items);
      if (this.cancelled() || this.sessionUser() !== owner) return false;
      const next = this.nextItem(items, turns);
      if (!next) return false;
      if (!compared.has(next.id)) return true;
      const outcome = this.isExpired(next)
        ? await this.uploadExpired(next, turns)
        : await this.uploadFresh(next, turns);
      if (outcome === "auth" || outcome === "limited") return false;
    }
  }

  /** 第 4 步可以传的：没到期、没被拒绝、不在退避里（“立即同步”在 `run()` 里已经把退避清零）。 */
  private uploadable(item: LocalItem): boolean {
    if (item.state !== "saved" || item.blocked || item.maybeSent) return false;
    if (this.now() >= deleteAt(item)) return false; // 到期的走补传
    return (this.nextAttemptAt.get(item.id) ?? 0) <= this.now();
  }

  /**
   * 下一条传谁（`items` 按首次保存时间从早到晚）：没到期的在前，到期的在后，但不越过同一位客户、同一组
   * 名片里更早、这一轮还没轮过的那一条——记录序号按到达的先后定。更早的已经到期时，先传别的新内容，
   * 再传它，跟在它后面的接着传，都不用等其他到期的。
   */
  private nextItem(items: LocalItem[], turns: Turns): LocalItem | undefined {
    const waiting = items.filter((item) =>
      this.isExpired(item)
        ? this.expiredDue(item, turns)
        : this.uploadable(item) && !turns.attempted.has(item.id),
    );
    const earlier = (item: LocalItem) =>
      waiting.slice(0, waiting.indexOf(item)).filter((other) => keepsOrder(other, item));
    const fresh = waiting.filter((item) => !this.isExpired(item));
    return (
      fresh.find((item) => earlier(item).length === 0) ??
      fresh.flatMap(earlier).find((item) => earlier(item).length === 0) ??
      waiting[0]
    );
  }

  private async uploadFresh(item: LocalItem, turns: Turns): Promise<UploadOutcome> {
    this.tryNow?.items.delete(item.id); // 正要试的就是它，这一轮结束后不用再补
    turns.attempted.add(item.id);
    const outcome = await this.uploadOne(item);
    // 这种结果只有用户能让它回到待上传（“重新转写”“改为打字”），那就是新的一次，这一轮里可以再传。
    if (outcome === "transcribe_failed") turns.attempted.delete(item.id);
    return outcome;
  }

  /**
   * 第 2 步：按编号补查“可能已发出”的内容。返回 false：429、401 或账号换了，这一轮结束。
   * 其他失败（没有回应、超时、5xx……）返回 true：没查到的保持“可能已发出”，这一轮不重发也不比较 epoch，
   * 剩下的批次也不查了（最多等一次超时），其他内容照常上传；下一轮再查。
   */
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
        const kind = classify(error);
        if (kind === "limited") await this.limit(owner, error);
        return kind !== "limited" && kind !== "auth";
      }
      for (const item of batch) {
        // 查到就是已经进了当时的团队（回执和业务行同一事务写入）——即使现在是“无法上传”也算成功。
        if (accepted.has(item.id)) await removeUploaded(item.id);
        else await setMaybeSent(item.id, false);
      }
    }
    return true;
  }

  /**
   * 第 3 步：存下时的 epoch 和现在不同 → 无法上传（被移除，或被移除后又重新加入）。返回比较过的编号。
   * 只比较读 `/me` 之前就在清单里的（`before`）：读 `/me` 或等回执途中存下的，epoch 可能比 `me` 新。
   * “可能已发出”的不比较：它可能已经入库，标成“无法上传”会丢掉这个标记，到期时被当作没传上删除。
   */
  private async compareEpochs(
    owner: string,
    me: MeInfo,
    before: ReadonlySet<string>,
  ): Promise<Set<string>> {
    const items = (await listItems(owner)).filter((item) => before.has(item.id) && !item.maybeSent);
    for (const item of items) {
      if (item.blocked || item.membershipEpoch === me.epoch) continue;
      await markBlocked(item.id, { reason: "epoch_mismatch", rejoined: item.teamId === me.teamId });
    }
    return new Set(items.map((item) => item.id));
  }

  /** 本账号满 7 天、未满 30 天的内容（满 30 天的归 `runExpiry`）。 */
  private isExpired(item: LocalItem): boolean {
    const now = this.now();
    return now >= deleteAt(item) && now < hardLimitAt(item) && item.state !== "recording";
  }

  /** “无法上传”的内容满 7 天：不补传，直接删除并记清单。有没有网都执行。 */
  private async deleteUnuploadable(owner: string, items: LocalItem[]): Promise<void> {
    for (const item of items) {
      if (!this.isExpired(item) || !isUnuploadable(item)) continue;
      if (this.cancelled() || this.sessionUser() !== owner) return;
      await deleteToList(item.id, "unuploadable_expired", this.now());
    }
  }

  /** 第 5 步轮得到的：到期、能补传、这一轮还没试过，也不在等下一次。 */
  private expiredDue(item: LocalItem, turns: Turns): boolean {
    if (!this.isExpired(item) || isUnuploadable(item) || item.maybeSent) return false;
    if (turns.retried.has(item.id)) return false;
    return (this.expiredRetries.get(item.id)?.at ?? 0) <= this.now();
  }

  /**
   * 第 5 步：到期内容的一次补传（ea08d 第 7 点、ea08e 更正）。能走到这里说明 `/me` 读到了、标识相同；
   * `/me` 读不到（没网、登录过期、被掐断、暂时失败）时整轮跳过，不删，也不算试过。
   * 成功按成功；明确被拒删除；没有明确结果查回执，查到按成功，其余（没入库，或查询本身没结果）→ 这次不删，
   * 标“已到期，等待上传”，从失败的这一刻起按退避表等，页面开着就自己再试（EA-M1A-03）。
   * 有了结果才记：只有没有明确结果（`unclear`）算失败一次；没真的试成的（登录读不到、换了账号、被叫停、429）
   * 次数不变。
   * 没网、掐断和暂时失败永远不是删除的理由（PO 2026-12-31，EA-CLOUD-06）；30 天硬上限在 `runExpiry`，照旧。
   */
  private async uploadExpired(item: LocalItem, turns: Turns): Promise<UploadOutcome> {
    this.tryNow?.items.delete(item.id); // 正要试的就是它，这一轮结束后不用再补
    turns.retried.add(item.id);
    if (item.expiry !== "waiting") this.catchingUp = true; // `uploadOne` 马上通知页面
    const outcome = await this.uploadOne(item, { expired: true });
    if (outcome === "unclear") {
      const failures = (this.expiredRetries.get(item.id)?.failures ?? 0) + 1;
      this.expiredRetries.set(item.id, { failures, at: this.now() + backoff(failures) });
    } else if (outcome === "uploaded" || outcome === "lost") {
      this.expiredRetries.delete(item.id);
    } else if (outcome === "blocked" || outcome === "rejected" || outcome === "transcribe_failed") {
      await deleteToList(
        item.id,
        outcome === "blocked" ? "unuploadable_expired" : "expired",
        this.now(),
      );
      this.expiredRetries.delete(item.id);
    }
    // 没到期、刚才没传上的，退避满了就可以再试，不用等所有到期的轮完；反过来，它们再试之前
    // 至少有一条到期的轮过，所以一直失败的新内容也不会让到期的一直轮不到。
    turns.attempted.clear();
    return outcome;
  }

  /**
   * 上传一条（第 4、5 步）。`expired`：到期补传——没有明确结果时查一次回执决定删不删（由调用方处理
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
   * 429、登录没恢复或失效 → 原样抛出，由 `refused` 处理。
   */
  private async deletedReason(item: LocalItem): Promise<RejectReason | null> {
    if (item.target.kind === "inbox") return "exhibition_deleted";
    try {
      await this.api.notesConversation(item.exhibitionId, item.ownerUserId);
      return "lead_deleted";
    } catch (error) {
      const kind = classify(error);
      if (kind === "not_found") return "exhibition_deleted";
      if (kind === "limited" || kind === "auth") throw error;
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
    if (sessionUnreachable(error) && expired) {
      // 请求没有发出，不算试过：登录恢复后在同一次打开里再补传（架构师审草案第 7 点）。
      await setExpiryWaiting(item.id);
    }
    if (kind === "auth") return "auth";
    if (!(await this.stillOwner(item))) return "auth";
    if (kind === "limited") {
      await this.limit(item.ownerUserId, error);
      if (expired) {
        // 到期补传碰到 429 不算试过：这次不删，等满后在同一次打开里再试。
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
      if (reason === null) {
        if (!expired) return this.temporaryFailure(item, errorCode(error));
        await setExpiryWaiting(item.id);
        return "unclear";
      }
      if (!expired) await markRejected(item.id, reason, errorCode(error));
      return "rejected";
    }
    if (!expired)
      await markRejected(item.id, "server", errorCode(error), (error as SyncError).message);
    return "rejected";
  }

  /**
   * 转写途中用户点了“改为打字”（转写失败过的到期录音会自己再试，面板上仍能点）：这次转写的结果不管是什么都
   * 不能用，否则会盖掉或删掉用户打的字。打的字由“现在就试”补的那一轮上传。
   */
  private async replaced(item: LocalItem): Promise<boolean> {
    const latest = await getItem(item.id).catch(() => null);
    return latest !== null && latest.captureKind !== item.captureKind;
  }

  private async upload(listed: LocalItem, expired: boolean): Promise<UploadOutcome> {
    if (await this.cancelledFor(listed)) return "auth";
    // 重读一次：读清单以后用户可能刚把录音改成了打字。
    const item = await getItem(listed.id).catch(() => null);
    if (!item) return "auth";
    let conversationId: string;
    try {
      conversationId = await this.conversationFor(item);
    } catch (error) {
      // 先看它：登录没恢复时 `stillOwner` 也读不到账号，会当成换了账号。下面几处相同。
      if (sessionUnreachable(error)) return this.refused(item, error, expired);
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
        if (await this.replaced(item)) return "replaced";
        if (sessionUnreachable(error)) return this.refused(item, error, expired);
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
            // （PO 2026-12-31）。照片留着，按退避再试，最晚到 30 天。
            await setExpiryWaiting(item.id);
            return "unclear";
          }
          if (!expired) await markTranscribeFailed(item.id, failure);
          return "transcribe_failed";
        }
        return this.refused(item, error, expired);
      }
      if (await this.replaced(item)) return "replaced";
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
      if (sessionUnreachable(error)) {
        await setMaybeSent(item.id, false); // 没有发出
        return this.refused(item, error, expired);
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
      // 提交已经发出，只是查不了回执：“可能已发出”留着，登录恢复后第 2 步先查。
      if (sessionUnreachable(receiptError)) return this.refused(item, receiptError, expired);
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
      // 再试时用同一个编号再提交，不用重新转写。
      await setExpiryWaiting(item.id);
      return "unclear";
    }
    return this.temporaryFailure(item, errorCode(error));
  }

  /**
   * 不需要网络的到期处理，对本机所有账号执行（ea08d 第 9 点、ea08e、owner 30 天）：
   * - 满 30 天：一律删除并记进所属账号的清单（登录页也执行；正在上传的那条等它结束）；
   * - 有人登录、内容属于别的账号、已满 7 天：直接删除，不补传，告知等所属账号登录时显示；
   * - 没有人登录（`sessionUser` 为 null），或登录还没恢复（`loginUnconfirmed`）：只做 30 天。
   * 所属账号登录着的到期内容由 `run()` 的补传处理（要网络）。
   */
  async runExpiry(): Promise<void> {
    const session = this.sessionUser();
    const mayDeleteOthers = session !== null && !this.loginUnconfirmed();
    const now = this.now();
    for (const item of await listAllItems()) {
      if (item.id === this.inFlight || item.state === "recording") continue;
      if (now >= hardLimitAt(item)) {
        await deleteToList(item.id, "hard_limit", now);
      } else if (mayDeleteOthers && item.ownerUserId !== session && now >= deleteAt(item)) {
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

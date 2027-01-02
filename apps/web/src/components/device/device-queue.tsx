"use client";

/**
 * 这台手机上的待上传队列在页面里的入口（EA-08）：一个 React 上下文，外壳装一次，页面用 `useDeviceQueue()`。
 *
 * 职责：
 * - 订阅本机内容的变化，给出当前账号的内容、数量和同步胶囊的状态（ea08b 第 1 点）；
 * - 驱动同步引擎：打开页面、回到前台、恢复联网、存下新内容、点“立即同步”、前台每 60 秒（提案 §4.1）；
 *   前台每 60 秒也做到期检查（30 天上限、别的账号的到期内容）；
 * - “放弃本机内容”（ea08b 第 2 点）：先停同步、等正在上传的那一条结束，再删；
 * - 页面加载时把上次没来得及转正的录音草稿转成正式内容，交给记录首页提示“上次的录音被打断”；
 * - 记下这台手机上最后一个有会话的账号（登录页横幅的 N 只算它，架构师 Q10）。
 *
 * 只处理当前账号的内容；别的账号的内容不可见、不上传（ea08d 第 9 点）。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { DataFlow } from "@/content/data-use-notice";
import type { SyncStatus } from "../ui/sync-pill";
import { DeletionNotice } from "./deletion-notice";
import { SyncPanel } from "./sync-panel";
import { SESSION_UNREACHABLE } from "@/lib/api-client";
import { countsChanged } from "@/lib/counts-changed";
import { queueApi } from "@/lib/local-queue/queue-api";
import {
  countsOf,
  deleteItems,
  finishRecording,
  listDeleted,
  listItems,
  markNotified,
  replaceWithText,
  retryTranscription,
  saveText,
  setMeta,
  subscribe,
} from "@/lib/local-queue/store";
import { SyncEngine, webLock, type RunOptions } from "@/lib/local-queue/sync";
import { isUnsavedDraft } from "@/lib/local-queue/unsaved-capture";
import { loginRefused } from "@/lib/login-refusal";
import { storedUserId } from "@/lib/stored-session";
import { getSupabase } from "@/lib/supabase";
import { EXPIRY_CHECK_MS } from "@/lib/local-queue/time";
import type {
  CaptureContext,
  DeletedEntry,
  ItemTarget,
  LocalItem,
  QueueCounts,
} from "@/lib/local-queue/types";

export { LAST_SESSION_KEY } from "@/lib/sign-out";
import { LAST_SESSION_KEY, refreshImpossible } from "@/lib/sign-out";

export type DiscardResult =
  { ok: true; deleted: number } | { ok: false; deleted: number; remaining: number };

export type DeviceQueue = {
  /** 当前账号（没有会话时 null）。 */
  userId: string | null;
  /** IndexedDB 不可用（例如被浏览器禁用）。 */
  unavailable: boolean;
  ready: boolean;
  items: LocalItem[];
  counts: QueueCounts;
  /** 胶囊的状态；null：还没数出（或数不出）手机上有几条，这时不能说“已全部上传”。 */
  sync: SyncStatus | null;
  online: boolean;
  /** 还没告知的已删除内容（只给所属账号看）。 */
  unnotified: DeletedEntry[];
  /** 页面加载时发现的、被打断的录音（时长毫秒）。 */
  recovered: number | null;
  clearRecovered: () => void;
  /** 存下时需要的上下文（团队、epoch、展会、目标）。没有当前展会时返回 null。 */
  captureContext: (target?: ItemTarget, captureGroupId?: string | null) => CaptureContext | null;
  saveTyped: (
    text: string,
    target?: ItemTarget,
    captureGroupId?: string | null,
  ) => Promise<LocalItem>;
  syncNow: () => Promise<void>;
  /** ea08b 第 2 点：删除当前账号的本机内容（缺省全部）。删不干净返回失败和剩余条数。 */
  discard: (filter?: (item: LocalItem) => boolean) => Promise<DiscardResult>;
  retryTranscription: (id: string) => Promise<void>;
  /**
   * “改为打字”：`old` 是打字页打开时的那一条，这时它可能已经不在手机上了。登录的已经不是它的账号时抛出，
   * 什么都不写、录音不动（见 `mayStoreFor`）。
   */
  replaceWithText: (old: LocalItem, text: string) => Promise<void>;
  markNotified: (ids: string[]) => Promise<void>;
  /** 有内容存下或修改后调用：立即试一次同步。`itemId`：改的是已有的这一条，它不等退避。 */
  kick: (itemId?: string) => void;
  /** 正在上传的那一条（同步面板“上传中”）。 */
  inFlight: string | null;
  /** 正在补传还没试过的到期内容（首页横幅，见 `catchUpCount`）。 */
  catchingUp: boolean;
  /** 服务器说请求太频繁（429），正在等一会儿再试。 */
  limited: boolean;
  /**
   * 同步面板（点胶囊或横幅的“立即同步”）。`sync`：打开时立即开始上传。
   * `discardBlocked`：打开就是“放弃这 N 条”的二次确认（首页横幅下的按钮，states.md 05-03）。
   */
  panelOpen: boolean;
  openPanel: (options?: { sync?: boolean; discardBlocked?: boolean }) => void;
  closePanel: () => void;
  /** 面板打开时要直接显示的二次确认；面板读一次后调用 `consumePanelIntent` 清掉。 */
  panelIntent: "discard_blocked" | null;
  consumePanelIntent: () => void;
};

const DeviceQueueContext = createContext<DeviceQueue | null>(null);

export function useDeviceQueue(): DeviceQueue {
  const value = useContext(DeviceQueueContext);
  if (!value) throw new Error("useDeviceQueue 只能在已登录外壳里使用。");
  return value;
}

/** 可选版本：外壳之外（例如邀请页）没有队列时返回 null。 */
export function useOptionalDeviceQueue(): DeviceQueue | null {
  return useContext(DeviceQueueContext);
}

export type CaptureBase = {
  userId: string;
  teamId: string;
  teamName: string;
  epoch: string;
  exhibition: { id: string; timezone: string } | null;
};

/**
 * 引擎在回调里读“现在是谁登录、在哪个展会”：放在模块级的可变对象里（一个页面只有一个外壳；
 * 换账号时外壳按用户重建，effect 立即写进新的账号）。引擎本身每个页面一个：同步只有一轮在跑。
 */
const currentSession: {
  base: CaptureBase | null;
  /** 有登录会话；false 时 `base` 只是手机上存着的登录（本机账号）或刚被拒绝的登录（ADR 0020）。 */
  confirmed: boolean;
  /** 外壳的“同步读到了数据去向”回调（`DeviceQueueProvider` 的 `onDataFlow`）。 */
  onDataFlow: ((flow: DataFlow) => void) | null;
} = { base: null, confirmed: true, onDataFlow: null };
let engineInstance: SyncEngine | null = null;

/**
 * 同步最近一次是不是因为读不到登录才没做成。只有这时换到新令牌才要补一轮；令牌平常也会换新，而且手机时钟
 * 比服务器快 1 小时左右时每次读登录都换，见到新令牌就同步会停不下来（QA D-1）。
 */
let loginMissing = false;

/** 照原样调用，顺便记下 `loginMissing`。 */
function watched<A extends unknown[], T>(call: (...args: A) => Promise<T>) {
  return async (...args: A): Promise<T> => {
    try {
      const result = await call(...args);
      loginMissing = false;
      return result;
    } catch (error) {
      loginMissing = (error as { code?: string } | null)?.code === SESSION_UNREACHABLE;
      throw error;
    }
  };
}

function syncEngine(): SyncEngine {
  engineInstance ??= new SyncEngine({
    api: {
      me: watched(queueApi.me),
      notesConversation: watched(queueApi.notesConversation),
      transcribe: watched(queueApi.transcribe),
      recognizeCard: watched(queueApi.recognizeCard),
      submit: watched(queueApi.submit),
      receipts: watched(queueApi.receipts),
    },
    sessionUser: () => currentSession.base?.userId ?? null,
    // 同步每一轮都读 `/me`，外壳只在加载和回到前台时读：把同步读到的数据去向交给外壳，下一次录音或
    // 拍名片前才会按现在的配置决定要不要再出说明（EA-17 验收 8）。只交给同一个账号的外壳。
    onAccount: (me) => {
      if (me.dataFlow && me.userId === currentSession.base?.userId)
        currentSession.onDataFlow?.(me.dataFlow);
    },
    // 共用的登录会话此刻属于谁：别的标签页换了账号时它先变（D1 的兜底）。
    currentAccount: async () => {
      const account = (await getSupabase().auth.getSession()).data.session?.user.id ?? null;
      // 请求没有回应，接着又读不到登录：这一轮也会结束。
      if (account === null) loginMissing = true;
      return account;
    },
    loginUnconfirmed: () => !currentSession.confirmed || loginRefused(),
    lock: webLock(),
  });
  return engineInstance;
}

/**
 * 退出登录后清掉模块里还记着的这个账号（离线退出时页面不整页跳转，模块变量不会自己消失）：
 * 停掉同步引擎（等正在进行的一轮结束）、丢掉引擎实例和它的会话 id 缓存、取消重试计时。
 */
export function forgetDeviceSession(): void {
  currentSession.base = null;
  currentSession.onDataFlow = null;
  loginMissing = false;
  if (retryTimer !== null) window.clearTimeout(retryTimer);
  retryTimer = null;
  void engineInstance?.stop();
  engineInstance = null;
}

/**
 * 现在能不能替这个账号存：浏览器里存着的登录就是它，或者登录在这一页上被拒绝了、页面还留着（ADR 0020）。
 * 别的标签页换了账号或退出时，这一页可能还没来得及离开。直接读存储，不用 `getSession()`：令牌过期又断网时
 * 它也回答“没有登录”。
 */
function mayStoreFor(ownerUserId: string): boolean {
  const stored = storedUserId();
  return stored === null ? loginRefused() : stored === ownerUserId;
}

/**
 * “改为打字”存下时的上下文：展会、时区、目标和分组用原来那条的。团队名和 epoch：现在还在同一个团队就用现在的，
 * 和直接打字一样（移出又加入以后也传得上去）；已经在别的团队或还没读到 `/me` 就用原来的，不会传进别的团队，
 * 最多标“无法上传”、留在手机上。
 */
function replacementContext(old: LocalItem, current: CaptureBase | null): CaptureContext {
  const member =
    current?.userId === old.ownerUserId && current.teamId === old.teamId ? current : null;
  return {
    ownerUserId: old.ownerUserId,
    teamId: old.teamId,
    teamName: member?.teamName ?? old.teamName,
    membershipEpoch: member?.epoch ?? old.membershipEpoch,
    exhibitionId: old.exhibitionId,
    exhibitionTimeZone: old.exhibitionTimeZone,
    target: old.target,
    captureGroupId: old.captureGroupId,
  };
}

/** 跑一轮同步。登录在这一页上被拒绝以后，页面可能还留着：什么都不发，等重新登录。 */
async function syncOnce(engine: SyncEngine, options?: RunOptions): Promise<void> {
  if (loginRefused()) return;
  await engine.run(options).catch(() => undefined);
}

/**
 * 暂时失败后的退避（5 秒、30 秒、2 分钟……）结束时再跑一轮，不等前台每 60 秒的检查。
 * 页面在后台时不跑（回到前台会立即同步）。
 */
let retryTimer: number | null = null;

function scheduleRetry(engine: SyncEngine): void {
  if (retryTimer !== null) window.clearTimeout(retryTimer);
  retryTimer = null;
  const next = engine.nextRetryAt();
  if (next === null) return;
  retryTimer = window.setTimeout(
    () => {
      retryTimer = null;
      if (document.visibilityState !== "visible") return;
      void syncOnce(engine).then(() => scheduleRetry(engine));
    },
    Math.max(0, next - Date.now()) + 50,
  );
}

/** 一轮上传很长时，首页数字最多压这么久就读一次；要短于 `QUEUE_READ_GAP_MS`，两个等待才不会加起来。 */
const COUNTS_HOLD_MS = 2_000;

export function syncStatusOf(counts: QueueCounts, online: boolean): SyncStatus {
  const unuploadable = counts.rejected + counts.blocked;
  if (unuploadable > 0) return { kind: "failed", count: unuploadable };
  if (!online) return { kind: "offline" };
  if (counts.uploading && counts.pending > 0) return { kind: "uploading", count: counts.pending };
  if (counts.pending > 0) return { kind: "pending", count: counts.pending };
  return { kind: "synced" };
}

export function DeviceQueueProvider({
  base,
  ownerId = base?.userId ?? null,
  reloadAccount,
  fromSnapshot = false,
  loginStamp = "",
  onDataFlow,
  children,
}: {
  /** 当前账号和团队；外壳还没读到 `/me` 时为 null（这时不上传，只读本机内容）。 */
  base: CaptureBase | null;
  /**
   * 登录会话的账号，读本机内容用。和 `base` 分开：`/me` 失败时 `base` 是 null，可是手机上的内容还在，
   * 数量和胶囊必须照实显示——否则空列表会被说成“已全部上传”，内容就一直留在手机上没人知道。
   */
  ownerId?: string | null;
  /** `/me` 读取失败时重新读取：没有它就不能上传，“立即同步”先做这一步，读到后自动开始上传。 */
  reloadAccount?: () => void;
  /** `base` 来自手机上存的副本（打开时没读到 `/me`）。变回 false 就是读到了，立即同步一次（EA-M1A-01）。 */
  fromSnapshot?: boolean;
  /**
   * 现在这份登录的访问令牌；null：登录还没恢复或被拒绝了。登录恢复时立即同步一次，不等前台每 60 秒的检查
   * （EA-M1A-04）：从 null 变成有令牌，或刚才那一轮因为读不到登录才停下、现在换到了新的。
   * 登录一直有效、只是换了新令牌时不同步。没有内容时这一次不发请求。
   */
  loginStamp?: string | null;
  /**
   * 同步读 `/me` 时读到的数据去向（只在读到了、且是当前账号时调用）。内容没变也会调用，
   * 由外壳比较后决定要不要更新。
   */
  onDataFlow?: (flow: DataFlow) => void;
  children: ReactNode;
}) {
  // 有 `/me` 才有：上传、到期检查、录音草稿转正都等它。
  const userId = base?.userId ?? null;
  const [items, setItems] = useState<LocalItem[]>([]);
  const [deleted, setDeleted] = useState<DeletedEntry[]>([]);
  const [ready, setReady] = useState(false);
  // 最近一次读本机内容成功了：只有这时“一条都没有”才可信。
  const [counted, setCounted] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const [recovered, setRecovered] = useState<number | null>(null);
  const [inFlight, setInFlight] = useState<string | null>(null);
  const [catchingUp, setCatchingUp] = useState(false);
  const [limited, setLimited] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelIntent, setPanelIntent] = useState<"discard_blocked" | null>(null);
  const session = currentSession;
  const engine = syncEngine();
  useEffect(() => {
    session.base = base;
    session.confirmed = loginStamp !== null;
  }, [session, base, loginStamp]);
  useEffect(() => {
    session.onDataFlow = onDataFlow ?? null;
    return () => {
      session.onDataFlow = null;
    };
  }, [session, onDataFlow]);

  // 订阅本机内容的变化（本页和别的标签页），读当前账号的内容和已删除清单。
  // 顺便看有没有影响首页数字的变化（EA-FIX-01）：一条不在了（传上去了，在哪个标签页传的都算；删除也算，
  // 多读一次无妨），或变成、不再是“需要重试”。在这里比较而不在渲染后比较：两次读取可能合成一次渲染，
  // 中间那条很快传完的就看不见了。一轮上传还没结束时先不说，等传完一起说；一轮很长时最多压 2 秒。
  useEffect(() => {
    if (!ownerId) return;
    let active = true;
    let before: Map<string, boolean> | null = null;
    let changed = false;
    let hold: number | undefined;
    const tell = () => {
      window.clearTimeout(hold);
      hold = undefined;
      changed = false;
      countsChanged("queue");
    };
    const compare = (mine: LocalItem[]) => {
      const now = new Map(mine.map((item) => [item.id, item.state === "transcribe_failed"]));
      for (const [id, failed] of before ?? []) if (now.get(id) !== failed) changed = true;
      before = now;
      if (!changed) return;
      if (!engine.uploading) tell();
      else hold ??= window.setTimeout(tell, COUNTS_HOLD_MS);
    };
    const load = async () => {
      try {
        const [mine, removed] = await Promise.all([listItems(ownerId), listDeleted(ownerId)]);
        if (!active) return;
        setItems(mine);
        setDeleted(removed);
        setUploading(engine.uploading);
        setInFlight(engine.inFlight);
        setCatchingUp(engine.catchingUp);
        setLimited(engine.waitingAfterLimit());
        setCounted(true);
        setReady(true);
        compare(mine);
      } catch {
        if (!active) return;
        setCounted(false);
        setUnavailable(true);
        setReady(true);
      }
    };
    void load();
    const unsubscribe = subscribe(() => void load());
    return () => {
      active = false;
      window.clearTimeout(hold);
      unsubscribe();
    };
  }, [ownerId, engine]);

  // 页面加载：记下最后有会话的账号；把上次没来得及转正的录音草稿转成正式内容。
  useEffect(() => {
    if (!userId) return;
    void setMeta(LAST_SESSION_KEY, userId).catch(() => undefined);
    void (async () => {
      try {
        // 没存进手机、还在面板上等用户决定的那几段除外：它们的半截草稿由面板处理，转正就会多出一条。
        const drafts = (await listItems(userId)).filter(
          (item) => item.state === "recording" && !isUnsavedDraft(item.id),
        );
        let longest = 0;
        for (const draft of drafts) {
          await finishRecording(draft.id);
          longest = Math.max(longest, draft.durationMs ?? 0);
        }
        if (drafts.length) setRecovered(longest);
      } catch {
        setUnavailable(true);
      }
    })();
  }, [userId]);

  const runAll = useCallback(
    async (options: RunOptions = {}) => {
      await engine.runExpiry().catch(() => undefined);
      if (!session.base) return;
      await syncOnce(engine, options);
      scheduleRetry(engine);
    },
    [engine, session],
  );

  // 什么时候同步：现在、回到前台、恢复联网、前台每 60 秒。没有后台计时器（提案 §4.1、§5.4）。
  useEffect(() => {
    if (!userId) return;
    engine.newOpen();
    void runAll();
    const onVisibility = () => {
      if (document.visibilityState === "hidden") engine.onHidden();
      else {
        engine.onVisible();
        void runAll();
      }
    };
    // 恢复联网：正在等退避的马上试，不等 10 分钟（429 的等待不变，架构师 2027-01-01）。
    const onOnline = () => void runAll({ online: true });
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void runAll();
    }, EXPIRY_CHECK_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [userId, engine, runAll]);

  // 副本换成了真的 `/me`：账号没有变，上面的 effect 不会再跑，在这里立即同步。先等进行中的一轮结束：
  // 它可能是断网时开始的，正等着超时，`run()` 只会把它原样还回来。
  const wasSnapshot = useRef(fromSnapshot);
  useEffect(() => {
    const recovered = wasSnapshot.current && !fromSnapshot;
    wasSnapshot.current = fromSnapshot;
    if (recovered && userId) void engine.idle().then(() => runAll());
  }, [fromSnapshot, userId, engine, runAll]);

  const lastStamp = useRef(loginStamp);
  useEffect(() => {
    const before = lastStamp.current;
    lastStamp.current = loginStamp;
    if (!userId || loginStamp === null || loginStamp === before) return;
    // 先等进行中的一轮结束：它可能正要因为读不到登录而停下。
    void engine.idle().then(() => {
      if (before !== null && !loginMissing) return;
      loginMissing = false; // 一次只补一轮
      void runAll();
    });
  }, [loginStamp, userId, engine, runAll]);

  // 有没有网络和 `/me` 无关：读取失败的页面上胶囊也要照常显示“离线”。
  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  const captureContext = useCallback(
    (target: ItemTarget = { kind: "inbox" }, captureGroupId: string | null = null) => {
      const current = session.base;
      if (!current?.exhibition) return null;
      return {
        ownerUserId: current.userId,
        teamId: current.teamId,
        teamName: current.teamName,
        membershipEpoch: current.epoch,
        exhibitionId: current.exhibition.id,
        exhibitionTimeZone: current.exhibition.timezone,
        target,
        captureGroupId,
      } satisfies CaptureContext;
    },
    [session],
  );

  const kick = useCallback(
    (itemId?: string) => {
      void syncOnce(engine, { item: itemId }).then(() => scheduleRetry(engine));
    },
    [engine],
  );

  const saveTyped = useCallback(
    async (text: string, target?: ItemTarget, captureGroupId?: string | null) => {
      const context = captureContext(target, captureGroupId);
      if (!context) throw new Error("没有当前展会");
      const item = await saveText(context, text);
      kick();
      return item;
    },
    [captureContext, kick],
  );

  const discard = useCallback(
    async (filter: (item: LocalItem) => boolean = () => true): Promise<DiscardResult> => {
      if (!ownerId) return { ok: true, deleted: 0 };
      // 令牌不可能刷新时不等进行中的一轮（它卡在刷新重试里约 25 秒，发不出请求；PO 2026-12-24）。
      // 它之后在每个请求前都会发现自己被叫停、内容已不在，什么都不发。其余情况照旧等它结束。
      await engine.stop({ wait: !refreshImpossible() });
      try {
        const result = await deleteItems(ownerId, filter);
        return result.remaining > 0
          ? { ok: false, deleted: result.deleted, remaining: result.remaining }
          : { ok: true, deleted: result.deleted };
      } catch {
        const remaining = (await listItems(ownerId).catch(() => [])).filter(filter).length;
        return { ok: false, deleted: 0, remaining };
      } finally {
        engine.resume();
      }
    },
    [engine, ownerId],
  );

  const value = useMemo<DeviceQueue>(() => {
    const counts = countsOf(items, uploading);
    const sync = syncStatusOf(counts, online);
    return {
      userId: ownerId,
      unavailable,
      ready,
      items,
      counts,
      sync: sync.kind === "synced" && !counted ? null : sync,
      online,
      // 删除告知等 `/me` 读到再弹，不盖在“没有读取到你的展会”上面。
      unnotified: userId ? deleted.filter((entry) => !entry.notified) : [],
      recovered,
      clearRecovered: () => setRecovered(null),
      captureContext,
      saveTyped,
      syncNow: async () => {
        if (!userId && reloadAccount) reloadAccount();
        else await runAll({ manual: true });
      },
      discard,
      retryTranscription: async (id) => {
        await retryTranscription(id);
        kick(id);
      },
      replaceWithText: async (old, text) => {
        if (!mayStoreFor(old.ownerUserId)) throw new Error("登录的已经不是这条内容的账号。");
        await replaceWithText(old.id, replacementContext(old, session.base), text);
        kick();
      },
      markNotified,
      kick,
      inFlight,
      catchingUp,
      limited,
      panelOpen,
      openPanel: (options) => {
        setPanelIntent(options?.discardBlocked ? "discard_blocked" : null);
        setPanelOpen(true);
        if (options?.sync) void runAll({ manual: true });
      },
      closePanel: () => {
        setPanelOpen(false);
        setPanelIntent(null);
      },
      panelIntent,
      consumePanelIntent: () => setPanelIntent(null),
    };
  }, [
    userId,
    ownerId,
    reloadAccount,
    counted,
    items,
    uploading,
    unavailable,
    ready,
    online,
    deleted,
    recovered,
    captureContext,
    saveTyped,
    runAll,
    session,
    discard,
    kick,
    inFlight,
    catchingUp,
    limited,
    panelOpen,
    panelIntent,
  ]);

  return (
    <DeviceQueueContext.Provider value={value}>
      {children}
      <SyncPanel />
      <DeletionNotice />
    </DeviceQueueContext.Provider>
  );
}

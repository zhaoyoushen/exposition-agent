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
  useState,
  type ReactNode,
} from "react";
import type { SyncStatus } from "../ui/sync-pill";
import { DeletionNotice } from "./deletion-notice";
import { SyncPanel } from "./sync-panel";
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
import { SyncEngine, webLock } from "@/lib/local-queue/sync";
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
  sync: SyncStatus;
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
  replaceWithText: (id: string, text: string) => Promise<void>;
  markNotified: (ids: string[]) => Promise<void>;
  /** 有内容存下或修改后调用：立即试一次同步。 */
  kick: () => void;
  /** 正在上传的那一条（同步面板“上传中”）。 */
  inFlight: string | null;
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
const currentSession: { base: CaptureBase | null } = { base: null };
let engineInstance: SyncEngine | null = null;

function syncEngine(): SyncEngine {
  engineInstance ??= new SyncEngine({
    api: queueApi,
    sessionUser: () => currentSession.base?.userId ?? null,
    // 共用的登录会话此刻属于谁：别的标签页换了账号时它先变（D1 的兜底）。
    currentAccount: async () =>
      (await getSupabase().auth.getSession()).data.session?.user.id ?? null,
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
  if (retryTimer !== null) window.clearTimeout(retryTimer);
  retryTimer = null;
  void engineInstance?.stop();
  engineInstance = null;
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
      void engine
        .run()
        .catch(() => undefined)
        .then(() => scheduleRetry(engine));
    },
    Math.max(0, next - Date.now()) + 50,
  );
}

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
  children,
}: {
  /** 当前账号和团队；外壳还没读到 `/me` 时为 null（这时不上传，只读本机内容）。 */
  base: CaptureBase | null;
  children: ReactNode;
}) {
  const userId = base?.userId ?? null;
  const [items, setItems] = useState<LocalItem[]>([]);
  const [deleted, setDeleted] = useState<DeletedEntry[]>([]);
  const [ready, setReady] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  const [recovered, setRecovered] = useState<number | null>(null);
  const [inFlight, setInFlight] = useState<string | null>(null);
  const [limited, setLimited] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelIntent, setPanelIntent] = useState<"discard_blocked" | null>(null);
  const session = currentSession;
  const engine = syncEngine();
  useEffect(() => {
    session.base = base;
  }, [session, base]);

  // 订阅本机内容的变化（本页和别的标签页），读当前账号的内容和已删除清单。
  useEffect(() => {
    if (!userId) return;
    let active = true;
    const load = async () => {
      try {
        const [mine, removed] = await Promise.all([listItems(userId), listDeleted(userId)]);
        if (!active) return;
        setItems(mine);
        setDeleted(removed);
        setUploading(engine.uploading);
        setInFlight(engine.inFlight);
        setLimited(engine.waitingAfterLimit());
        setReady(true);
      } catch {
        if (!active) return;
        setUnavailable(true);
        setReady(true);
      }
    };
    void load();
    const unsubscribe = subscribe(() => void load());
    return () => {
      active = false;
      unsubscribe();
    };
  }, [userId, engine]);

  // 页面加载：记下最后有会话的账号；把上次没来得及转正的录音草稿转成正式内容。
  useEffect(() => {
    if (!userId) return;
    void setMeta(LAST_SESSION_KEY, userId).catch(() => undefined);
    void (async () => {
      try {
        const drafts = (await listItems(userId)).filter((item) => item.state === "recording");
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
    async (manual = false) => {
      await engine.runExpiry().catch(() => undefined);
      if (!session.base) return;
      await engine.run({ manual }).catch(() => undefined);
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
    const onOnline = () => {
      setOnline(true);
      void runAll();
    };
    const onOffline = () => setOnline(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void runAll();
    }, EXPIRY_CHECK_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [userId, engine, runAll]);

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

  const kick = useCallback(() => {
    void engine
      .run()
      .catch(() => undefined)
      .then(() => scheduleRetry(engine));
  }, [engine]);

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
      if (!userId) return { ok: true, deleted: 0 };
      // 令牌不可能刷新时不等进行中的一轮（它卡在刷新重试里约 25 秒，发不出请求；PO 2026-12-24）。
      // 它之后在每个请求前都会发现自己被叫停、内容已不在，什么都不发。其余情况照旧等它结束。
      await engine.stop({ wait: !refreshImpossible() });
      try {
        const result = await deleteItems(userId, filter);
        return result.remaining > 0
          ? { ok: false, deleted: result.deleted, remaining: result.remaining }
          : { ok: true, deleted: result.deleted };
      } catch {
        const remaining = (await listItems(userId).catch(() => [])).filter(filter).length;
        return { ok: false, deleted: 0, remaining };
      } finally {
        engine.resume();
      }
    },
    [engine, userId],
  );

  const value = useMemo<DeviceQueue>(() => {
    const counts = countsOf(items, uploading);
    return {
      userId,
      unavailable,
      ready,
      items,
      counts,
      sync: syncStatusOf(counts, online),
      online,
      unnotified: deleted.filter((entry) => !entry.notified),
      recovered,
      clearRecovered: () => setRecovered(null),
      captureContext,
      saveTyped,
      syncNow: () => runAll(true),
      discard,
      retryTranscription: async (id) => {
        await retryTranscription(id);
        kick();
      },
      replaceWithText: async (id, text) => {
        await replaceWithText(id, text);
        kick();
      },
      markNotified,
      kick,
      inFlight,
      limited,
      panelOpen,
      openPanel: (options) => {
        setPanelIntent(options?.discardBlocked ? "discard_blocked" : null);
        setPanelOpen(true);
        if (options?.sync) void runAll(true);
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
    discard,
    kick,
    inFlight,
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

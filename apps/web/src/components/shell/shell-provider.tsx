"use client";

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
import { usePathname, useRouter } from "next/navigation";
import type { DataFlow } from "@/content/data-use-notice";
import { ApiError, apiRequest, resetMembership } from "@/lib/api-client";
import { forgetJoins } from "@/lib/join-in-flight";
import { getMeta, setMeta } from "@/lib/local-queue/store";
import { readFailureText } from "@/lib/request-failure";
import { DeviceQueueProvider, type CaptureBase } from "../device/device-queue";
import { chooseCurrentExhibition, type Exhibition } from "@/lib/exhibition-context";
import { signOutThisDevice } from "@/lib/sign-out";
import { useOnForeground } from "@/lib/use-on-foreground";
import { useAuth } from "../auth-provider";
import { usePendingCount } from "./use-pending-count";

/** GET /api/v1/me 的响应（EA-02a）。外壳只用到身份和团队名，其余字段由各页面按需读取。 */
export type Me = {
  user_id: string;
  display_name: string;
  role: "admin" | "member";
  /** 存下内容时记下它（EA-08）：上传时原样放进 X-Membership-Epoch。 */
  membership_epoch: string;
  team: { id: string; name: string; company_name: string; can_edit: boolean };
  /** 录音和文字会发给谁（架构师 Q21）：数据去向说明按它选写法。 */
  data_flow?: DataFlow;
};

/** 外壳最后一次读到的数据，按账号存在手机上：离线打开时用它，录音和打字照常可用（EA-08）。 */
type ShellSnapshot = { me: Me; exhibitions: Exhibition[]; currentId: string | null };

function snapshotKey(userId: string): string {
  return `shell:${userId}`;
}

/** 没有回应或超时（不是服务器明确的回答）：可以退回手机上存的外壳数据。 */
function offlineFailure(error: unknown): boolean {
  return error instanceof ApiError && error.status === 0;
}

type ExhibitionPage = { items: Exhibition[]; next_offset: number | null };

/** 外壳一次读取的展会数量：后端单页上限 100，足够覆盖切换列表；更多的在“我的展会”分页查看。 */
const SHELL_EXHIBITION_LIMIT = 100;

export type ShellState = {
  /** loading：首次读取中；ready：可用；error：读取失败，可 reload 重试。 */
  status: "loading" | "ready" | "error";
  error: string;
  reload: () => void;
  me: Me | null;
  email: string;
  /** 外壳已读取的展会（最多 100 个），用于顶部切换面板。 */
  exhibitions: Exhibition[];
  current: Exhibition | null;
  /**
   * 切换当前展会：先写回服务器（member_preferences），成功后再改界面。
   * 先写后改是为了让刷新页面、换设备时看到的和现在一致；写入失败返回 false，界面保持原样。
   */
  switchExhibition: (id: string) => Promise<boolean>;
  /** 新建或修改展会后更新外壳里的列表和当前展会，不必重新读取全部数据。 */
  upsertExhibition: (row: Exhibition) => void;
  /** 服务器上的“等你处理”（`GET /me/pending` 的 needs_action，EA-07）；本机的转写失败另算。 */
  pendingCount: number | null;
  /** 外壳数据来自手机上存的副本（离线打开）。 */
  offline: boolean;
  /** 切换/选择展会面板是否打开。放在外壳里：顶部条和页面正文的“选择展会”按钮打开的是同一个面板。 */
  switcherOpen: boolean;
  setSwitcherOpen: (open: boolean) => void;
  /** 退出登录；成功后跳到登录页。失败时返回错误文字。 */
  signOut: () => Promise<string | null>;
};

const ShellContext = createContext<ShellState | null>(null);

/** 读取外壳状态。只能在已登录路由组 `(app)` 里使用。 */
export function useShell(): ShellState {
  const value = useContext(ShellContext);
  if (!value) throw new Error("useShell 只能在已登录外壳 (app) 内使用。");
  return value;
}

/**
 * 已登录外壳的根（`app/(app)/layout.tsx`）：先确认登录，再提供三个全局状态
 * （visual-direction §4.3）：本人和团队、当前展会、同步状态；另加“待处理”数量。
 *
 * 失败语义：
 * - 没有会话 → 跳到 `/login?next=当前路径`，登录后回来；
 * - 读取 /me、/profile、/exhibitions 失败 → status=error，页面显示错误和“重新读取”，不显示“加载中”。
 *
 * 用户隔离：按用户 id 作为 key 重建状态，换账号时上一个账号的展会不会短暂显示给新账号。
 */
export function AppShellRoot({ children }: { children: ReactNode }) {
  const { session, loading, error } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const signingOutRef = useRef(false);

  useEffect(() => {
    if (loading || session || error || signingOutRef.current) return;
    router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [loading, session, error, pathname, router]);

  if (loading || !session)
    return (
      <main className="grid min-h-dvh place-items-center bg-paper px-4 font-sans text-body text-ink-2">
        <p role={error ? "alert" : "status"}>
          {loading ? "正在恢复登录状态…" : error || "正在前往登录页面…"}
        </p>
      </main>
    );
  return (
    <ShellStateProvider
      key={session.user.id}
      userId={session.user.id}
      email={session.user.email ?? ""}
      signingOutRef={signingOutRef}
    >
      {children}
    </ShellStateProvider>
  );
}

function ShellStateProvider({
  userId,
  email,
  signingOutRef,
  children,
}: {
  userId: string;
  email: string;
  signingOutRef: React.RefObject<boolean>;
  children: ReactNode;
}) {
  const router = useRouter();
  const [status, setStatus] = useState<ShellState["status"]>("loading");
  const [error, setError] = useState("");
  const [me, setMe] = useState<Me | null>(null);
  const [exhibitions, setExhibitions] = useState<Exhibition[]>([]);
  const [current, setCurrent] = useState<Exhibition | null>(null);
  const [attempt, setAttempt] = useState(0);
  // 回到前台时的重新读取是“安静的”：读取失败不把整页换成出错（页面上已有可用的数据），下次回来再读。
  const silent = useRef(false);
  const currentIdRef = useRef<string | null>(null);
  useEffect(() => {
    currentIdRef.current = current?.id ?? null;
  }, [current]);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [offline, setOffline] = useState(false);
  // 递增的“票号”：只接受最后一次读取或切换的结果，旧响应晚到时丢弃。
  const generation = useRef(0);
  // 切换展会单独计票：切换不能作废正在进行的首次读取，反之亦然。
  const switchGeneration = useRef(0);

  useEffect(() => {
    const ticket = ++generation.current;
    const stale = () => ticket !== generation.current;
    const quiet = silent.current;
    silent.current = false;
    (async () => {
      try {
        const [meBody, profile, page] = await Promise.all([
          apiRequest("/me") as Promise<Me>,
          apiRequest("/profile") as Promise<{ last_exhibition_id: string | null }>,
          apiRequest(`/exhibitions?limit=${SHELL_EXHIBITION_LIMIT}`) as Promise<ExhibitionPage>,
        ]);
        if (stale()) return;
        // 回到前台的重新读取：用户在本次使用中选的展会不能被选择规则改掉（规则只在外壳加载时用一次），
        // 所以以界面上的当前展会为准，只更新它的资料；它已被删除或没有权限时才重新按规则选。
        const lastId = (quiet && currentIdRef.current) || profile.last_exhibition_id;
        let candidates = page.items;
        if (lastId && !candidates.some((item) => item.id === lastId)) {
          // “最近打开”的展会不在第一页：先单独读取，选择规则第 1 条要看它是否在展期内。
          // 读不到（已删除或无权限）时当作没打开过。
          const last = await (apiRequest(`/exhibitions/${lastId}`) as Promise<Exhibition>).catch(
            () => null,
          );
          if (stale()) return;
          if (last) candidates = [...candidates, last];
        }
        const kept = quiet
          ? candidates.find((item) => item.id === currentIdRef.current)
          : undefined;
        const choice = kept
          ? { id: kept.id, changed: false }
          : chooseCurrentExhibition(
              candidates,
              candidates.some((item) => item.id === lastId) ? lastId : null,
              new Date(),
            );
        const chosen = candidates.find((item) => item.id === choice.id) ?? null;
        if (choice.changed && chosen) {
          // 自动选择的结果写回服务器；失败不影响使用，下次打开会重新选择。
          void apiRequest("/profile", {
            method: "PATCH",
            body: JSON.stringify({ last_exhibition_id: chosen.id }),
          }).catch(() => undefined);
        }
        setMe(meBody);
        setExhibitions(candidates);
        setCurrent(chosen);
        setError("");
        setOffline(false);
        setStatus("ready");
        void setMeta<ShellSnapshot>(snapshotKey(userId), {
          me: meBody,
          exhibitions: candidates,
          currentId: chosen?.id ?? null,
        }).catch(() => undefined);
      } catch (err) {
        if (stale() || quiet) return;
        // 离线打开：用手机上存的外壳数据，记录照常可用；内容存在手机上，联网后上传（EA-08）。
        if (offlineFailure(err)) {
          const cached = await getMeta<ShellSnapshot>(snapshotKey(userId)).catch(() => null);
          if (stale()) return;
          if (cached) {
            setMe(cached.me);
            setExhibitions(cached.exhibitions);
            setCurrent(cached.exhibitions.find((item) => item.id === cached.currentId) ?? null);
            setError("");
            setOffline(true);
            setStatus("ready");
            return;
          }
        }
        setError(readFailureText(err));
        setStatus("error");
      }
    })();
    return () => {
      generation.current += 1;
    };
  }, [userId, attempt]);

  const reload = useCallback(() => {
    setStatus("loading");
    setAttempt((value) => value + 1);
  }, []);

  // 页面回到前台时重新读取当前展会（EA-20 第 6 条）：别的设备可能切换了展会、改了日期或删除了展会。
  // 走和首次读取同一套选择规则；首次读取还没完成或失败时不插手（失败页有自己的“重新读取”）。
  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);
  useOnForeground(() => {
    if (statusRef.current !== "ready") return;
    silent.current = true;
    setAttempt((value) => value + 1);
  });

  const switchExhibition = useCallback(
    async (id: string) => {
      if (current?.id === id) return true;
      const ticket = ++switchGeneration.current;
      try {
        const row =
          exhibitions.find((item) => item.id === id) ??
          ((await apiRequest(`/exhibitions/${id}`)) as Exhibition);
        await apiRequest("/profile", {
          method: "PATCH",
          body: JSON.stringify({ last_exhibition_id: row.id }),
        });
        if (ticket !== switchGeneration.current) return false;
        setCurrent(row);
        setError("");
        return true;
      } catch (err) {
        if (ticket === switchGeneration.current) setError(readFailureText(err));
        return false;
      }
    },
    [current, exhibitions],
  );

  const upsertExhibition = useCallback((row: Exhibition) => {
    setExhibitions((old) =>
      old.some((item) => item.id === row.id)
        ? old.map((item) => (item.id === row.id ? row : item))
        : [row, ...old],
    );
    setCurrent((old) => (old?.id === row.id ? row : old));
  }, []);

  const signOut = useCallback(async () => {
    signingOutRef.current = true;
    const failure = await signOutThisDevice();
    if (failure) {
      signingOutRef.current = false;
      return failure;
    }
    resetMembership();
    // 正在路上的加入团队结果属于这个账号，退出后不能显示给下一个登录的人（D4 条件 2）。
    forgetJoins();
    router.replace("/login");
    return null;
  }, [router, signingOutRef]);

  const currentId = current?.id ?? null;
  const loadPendingCount = useCallback(async () => {
    if (!currentId) return null;
    const body = (await apiRequest(`/me/pending?exhibition_id=${currentId}`)) as {
      needs_action: number;
    };
    return body.needs_action;
  }, [currentId]);
  const pendingCount = usePendingCount(loadPendingCount);

  const base = useMemo<CaptureBase | null>(
    () =>
      me
        ? {
            userId: me.user_id,
            teamId: me.team.id,
            teamName: me.team.name,
            epoch: me.membership_epoch,
            exhibition: current ? { id: current.id, timezone: current.timezone } : null,
          }
        : null,
    [me, current],
  );

  const value = useMemo<ShellState>(
    () => ({
      status,
      error,
      reload,
      me,
      email,
      exhibitions,
      current,
      switchExhibition,
      upsertExhibition,
      pendingCount,
      offline,
      switcherOpen,
      setSwitcherOpen,
      signOut,
    }),
    [
      status,
      error,
      reload,
      me,
      email,
      exhibitions,
      current,
      switchExhibition,
      upsertExhibition,
      pendingCount,
      offline,
      switcherOpen,
      signOut,
    ],
  );
  return (
    <ShellContext.Provider value={value}>
      <DeviceQueueProvider base={base}>{children}</DeviceQueueProvider>
    </ShellContext.Provider>
  );
}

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
import { ApiError, apiRequest, resetMembership, SESSION_UNREACHABLE } from "@/lib/api-client";
import { FAILURE_TEXT } from "@/lib/failure-text";
import { forgetJoins } from "@/lib/join-in-flight";
import { getMeta, updateMeta } from "@/lib/local-queue/store";
import {
  customerOpen,
  forgetUnsaved,
  getUnsaved,
  pageInUse,
  useAnyCustomerOpen,
  usePageInUse,
  useUnsaved,
} from "@/lib/local-queue/unsaved-capture";
import { readFailureText } from "@/lib/request-failure";
import { DeviceQueueProvider, forgetDeviceSession, type CaptureBase } from "../device/device-queue";
import { chooseCurrentExhibition, isInDates, type Exhibition } from "@/lib/exhibition-context";
import { takeFlashNotice } from "@/lib/flash-notice";
import { forgetOnboardingSession } from "@/lib/onboarding";
import { clearSignup } from "@/lib/pending-signup";
import { loginReachable, shellSnapshotKey, signOutWithStatus } from "@/lib/sign-out";
import { storedUserEmail } from "@/lib/stored-session";
import { UnsavedCaptureHost } from "../record/unsaved-capture-host";
import { Button } from "../ui/button";
import { stayLeaving } from "../ui/use-stay-on-back";
import { useOnForeground } from "@/lib/use-on-foreground";
import { useAuth } from "../auth-provider";
import { useExhibitionCounts, type ExhibitionCounts } from "./use-exhibition-counts";
import { useRetryRead } from "./use-retry-read";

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

const snapshotKey = shellSnapshotKey;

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
  /** 登录会话里的账号 id：`me` 还没读到时就有（按账号记在手机上的标记用它，EA-21）。 */
  userId: string;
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
  /**
   * 当前展会在服务器上的三个数字；null：还没读到。页面用 `useHomeNumbers()`（加上了本机的“需要重试”），
   * 不直接用它。
   */
  counts: ExhibitionCounts | null;
  /** 外壳数据来自手机上存的副本（离线打开）。 */
  offline: boolean;
  /**
   * 发件人英文姓名（EA-10），来自外壳本来就读的 `/profile`；首页提示卡“填写发件人资料”据此出现（EA-21），
   * 不为它另发请求。null：还不知道（离线打开、接口没带这一项），这时不显示卡片。
   */
  senderName: string | null;
  /** 发件人资料页读到或保存了英文姓名后告诉外壳：回到首页时卡片马上消失，不用重新读取。 */
  noteSenderName: (name: string) => void;
  /** 切换/选择展会面板是否打开。放在外壳里：顶部条和页面正文的“选择展会”按钮打开的是同一个面板。 */
  switcherOpen: boolean;
  setSwitcherOpen: (open: boolean) => void;
  /** 退出登录；成功后跳到登录页。失败时返回错误文字。 */
  signOut: () => Promise<string | null>;
  /**
   * 登录在这一页上被明确拒绝了，页面还留着，是因为用户正在用它（EA-M1A-04）。不能提交的页面据此把输入框
   * 变成只读，底部换成“登录已过期，请重新登录”和“去登录”（`SubmitBar`）。
   */
  refused: boolean;
  /** 放下这一页还没提交的内容，去登录页；登录后回到这一页。 */
  goLogin: () => void;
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
 * - 登录存着但换不了新的（本机账号，ADR 0020）→ 用手机上的副本打开，录音和打字照常；登录恢复后在原地换成真的；
 * - 登录被明确拒绝 → 去登录页。例外：这一页正在用（正在记、有没提交的修改，或有没存进手机的内容），先留着，
 *   用完或用户点“去登录”再去（架构师审草案第 2 到 5 点）；这期间 `apiRequest` 什么都不发；
 * - 读取 /me、/profile、/exhibitions 失败 → status=error，页面显示错误和“重新读取”，不显示“加载中”；
 *   之后按退避、回到前台、恢复联网时自己再读，读到就照常显示（EA-M1A-01，`useRetryRead`）。
 *
 * 用户隔离：按用户 id 作为 key 重建状态，换账号时上一个账号的展会不会短暂显示给新账号。
 */
/**
 * 这个页面里已经离线退出过（模块变量）：之后在这个页面里怎么点“返回”，外壳都只显示“已退出登录”，
 * 不再画任何需要登录的页面。整页重新加载（转到登录页、刷新）后自然清掉。
 */
let signedOutHere = false;

/** 只在测试里用：把“已离线退出”的标记清掉。 */
export function resetSignedOutForTests(): void {
  signedOutHere = false;
}

/**
 * 退出成功后，把内存里还记着的上一个账号都清掉（离线时页面不整页跳转，这些不会自己消失）：
 * 成员身份缓存、正在路上的加入团队结果、跨页提示、注册中的邮箱、同步引擎、没存进手机的录音。外壳的展会、本人和
 * 团队数据在 `ShellStateProvider` 里，会话一没有它就整个卸载。手机上的副本 `signOutThisDevice` 已删。
 */
function forgetAccountInMemory(): void {
  resetMembership();
  // 正在路上的加入团队结果属于这个账号，退出后不能显示给下一个登录的人（D4 条件 2）。
  forgetJoins();
  takeFlashNotice();
  clearSignup();
  forgetOnboardingSession();
  forgetDeviceSession();
  forgetUnsaved();
}

export function AppShellRoot({ children }: { children: ReactNode }) {
  const { session, loading, error, localUserId, refusedUserId } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const signingOutRef = useRef(false);
  const [signedOut, setSignedOut] = useState(signedOutHere);

  // `usePageInUse` 不包括没存进手机、只在内存里的内容，要单独看。
  const unsaved = useUnsaved().length > 0;
  const inUse = usePageInUse() || unsaved;
  const refused = Boolean(refusedUserId);
  /** 用户在被拒绝以后点了“去登录”。 */
  const [givenUp, setGivenUp] = useState(false);
  if (givenUp && !refused) setGivenUp(false);
  // 没在用就马上收起，不管退出完成没有：不然没改过的页面也会写“你的修改还在这一页”。退出还没完成（几秒）时
  // `session` 还在，这时去登录页会被当作已登录又送回来，所以先停在“正在前往登录页面…”（见下面的 effect）。
  const keepRefused = !givenUp && inUse;
  const userId = refused
    ? keepRefused
      ? (refusedUserId ?? null)
      : null
    : (session?.user.id ?? localUserId ?? null);

  // 登录以后回到被拒绝时所在的那一页，不管用户后来是怎么离开它的。
  const refusedAt = useRef<string | null>(null);
  useEffect(() => {
    if (!refused) refusedAt.current = null;
    else if (userId) refusedAt.current ??= pathname;
  }, [refused, userId, pathname]);

  useEffect(() => {
    if (loading || userId || session || error || signingOutRef.current || signedOut) return;
    const go = () =>
      router.replace(`/login?next=${encodeURIComponent(refusedAt.current ?? pathname)}`);
    let active = true;
    const leave = () => {
      if (!active) return;
      go();
      // 去登录页还没完成又来一次后退（手机很慢时放开的那次才到）：网址被带回这里，再去一次。
      window.addEventListener("popstate", go);
    };
    // 没存进手机的内容刚存成或放弃：放开“留在这一页”时的后退还没到，等它到了再走，不然会停在这里。
    const leaving = stayLeaving();
    if (leaving) void leaving.then(leave);
    else leave();
    return () => {
      active = false;
      window.removeEventListener("popstate", go);
    };
  }, [loading, userId, session, error, pathname, router, signedOut]);

  /**
   * 退出已经完成（本机内容、清单、会话和手机上的账号数据都清了）之后去哪（PO 验收 8）：
   * 在线 → 和以前一样立刻转到 `/login`，前面不加任何检查；离线（`offline`：`navigator.onLine` 为 false，
   * 或退出请求没有回应）→ 不跳转，就在这一页显示“已退出登录”。历史记录的处理见 `trapHistory`。
   */
  const afterSignOut = useCallback(
    async (offline: boolean) => {
      forgetAccountInMemory();
      if (!offline) {
        router.replace("/login");
        return;
      }
      signedOutHere = true;
      trapHistory();
      setSignedOut(true);
    },
    [router],
  );

  const goLogin = useCallback(() => setGivenUp(true), []);

  if (signedOut) return <SignedOutScreen />;
  if (loading || !userId)
    return (
      <main className="grid min-h-dvh place-items-center bg-paper px-4 font-sans text-body text-ink-2">
        <p role={error ? "alert" : "status"}>
          {loading ? "正在打开…" : error || "正在前往登录页面…"}
        </p>
      </main>
    );
  return (
    <ShellStateProvider
      key={userId}
      userId={userId}
      email={session?.user.email ?? ""}
      loginStamp={session?.access_token ?? null}
      refused={refused}
      goLogin={goLogin}
      signingOutRef={signingOutRef}
      afterSignOut={afterSignOut}
    >
      {children}
    </ShellStateProvider>
  );
}

/**
 * “已退出登录”显示期间，“返回”（按一次或几次）都留在这一页（PO 验收 8；QA EA-QA-21 第 3 次中期）。
 *
 * 为什么要这样：上一条历史记录可能属于**别的文档**——例如整页打开的 `/me` 上直接退出，再往前是上一次
 * 整页加载的页面。“返回”到那里要从服务器取页面，离线时只会落到浏览器的离线页；而从记录页点进“我的”
 * 再“放弃并退出”时，上一条是同一个文档里的应用内页面，“返回”由外壳接住，所以两条路以前不一样。
 *
 * 做法：把当前记录换成 `/login`（刷新时打开的是登录页），再压一条同网址的记录；“返回”只会退到刚才那条
 * （同一个文档，不离开页面），`popstate` 时再压一条。真正去登录页时先 `releaseHistory()` 拆掉。
 */
let trapListener: (() => void) | null = null;

function trapHistory(): void {
  window.history.replaceState(window.history.state, "", "/login");
  window.history.pushState(window.history.state, "", "/login");
  if (trapListener) return;
  trapListener = () => window.history.pushState(window.history.state, "", "/login");
  window.addEventListener("popstate", trapListener);
}

/**
 * 拆掉“返回”陷阱，整页换成登录页：先退掉多压的那条记录，再替换剩下的那条，历史里只留一条登录页，
 * 之后在登录页“返回”一切照常（回到退出之前更早的页面）。
 */
function leaveToLogin(): void {
  if (trapListener) window.removeEventListener("popstate", trapListener);
  const hadTrap = trapListener !== null;
  trapListener = null;
  signedOutHere = false;
  if (!hadTrap) {
    window.location.replace("/login");
    return;
  }
  let gone = false;
  const go = () => {
    if (gone) return;
    gone = true;
    window.removeEventListener("popstate", go);
    window.location.replace("/login");
  };
  window.addEventListener("popstate", go);
  window.history.back();
  // 万一浏览器没有发 popstate：稍后照样替换。
  window.setTimeout(go, 400);
}

/**
 * 离线退出后的整页（Designer 2026-12-23）：和“先建一个展会”空状态一样居中——标题、正文、一个按钮；
 * 没有顶部条、底部导航，没有上一个账号的任何东西（这里根本不画外壳，旧的页面已经卸载）。
 * 出现时焦点到标题，读屏先读“已退出登录”。
 *
 * 去登录页：自动（`online` 事件）和“去登录”按钮走同一个条件——先确认 `/login` 打得开
 * （`loginReachable`）才整页转过去，绝不把人送到浏览器的离线页。按钮点了还是打不开：页面不动，
 * 正文下面一行“还是连接不上，请检查网络后再试一次。”，按钮可以再点。
 */
function SignedOutScreen() {
  const title = useRef<HTMLHeadingElement>(null);
  const [retryFailed, setRetryFailed] = useState(false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    title.current?.focus();
    const tryLeave = () => {
      void loginReachable().then((ok) => {
        if (ok) leaveToLogin();
      });
    };
    window.addEventListener("online", tryLeave);
    // 每 30 秒真的试一次（不看 navigator.onLine，它可能误报离线；QA ③）。页面在后台时不试。
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void loginReachable(fetch, undefined, true).then((ok) => {
        if (ok) leaveToLogin();
      });
    }, 30_000);
    return () => {
      window.removeEventListener("online", tryLeave);
      window.clearInterval(timer);
    };
  }, []);

  async function goToLogin() {
    if (checking) return;
    setChecking(true);
    // 按钮不看 navigator.onLine，一定真的试一次（QA ③）。
    const ok = await loginReachable(fetch, undefined, true);
    if (ok) {
      leaveToLogin();
      return;
    }
    setChecking(false);
    setRetryFailed(true);
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-paper px-4 font-sans text-body text-ink">
      <div className="grid justify-items-center gap-3 px-4 py-10 text-center">
        <h1 ref={title} tabIndex={-1} className="m-0 text-title font-bold text-ink outline-none">
          已退出登录
        </h1>
        <p className="m-0 max-w-xs text-meta text-muted">
          现在连接不上，登录页暂时打不开。连上后会自动转到登录页。
        </p>
        {retryFailed ? (
          <p role="alert" className="m-0 max-w-xs text-meta text-alert-ink">
            还是连接不上，请检查网络后再试一次。
          </p>
        ) : null}
        <div className="mt-1">
          <Button size="lg" loading={checking} onClick={() => void goToLogin()}>
            去登录
          </Button>
        </div>
      </div>
    </main>
  );
}

function ShellStateProvider({
  userId,
  email: sessionEmail,
  loginStamp,
  refused,
  goLogin,
  signingOutRef,
  afterSignOut,
  children,
}: {
  userId: string;
  email: string;
  /** 现在这份登录的访问令牌；null：登录还没恢复（本机账号），或被拒绝了。换成新的就说明刚连上过。 */
  loginStamp: string | null;
  refused: boolean;
  goLogin: () => void;
  signingOutRef: React.RefObject<boolean>;
  /** 退出成功之后：转到登录页，或离线时在原地显示“已退出登录”（`AppShellRoot`）。 */
  afterSignOut: (offline: boolean) => Promise<void>;
  children: ReactNode;
}) {
  // 没有登录会话时（本机账号、被拒绝以后）仍显示这个账号的邮箱。
  const [storedEmail] = useState(() => sessionEmail || storedUserEmail());
  const email = sessionEmail || storedEmail;
  const loginConfirmed = loginStamp !== null;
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
  const [senderName, setSenderName] = useState<string | null>(null);
  // 递增的“票号”：只接受最后一次读取或切换的结果，旧响应晚到时丢弃。
  const generation = useRef(0);
  // 切换展会单独计票：切换不能作废正在进行的首次读取，反之亦然。
  const switchGeneration = useRef(0);
  /**
   * 还欠一次按展期的选择（架构师 2027-01-01，ADR 0020）：用手机上的副本打开，选出来的展会今天不在展期内，
   * 副本里可能缺了今天的。登录恢复后第一次读到时补选一次，是“恢复后当前展会不变”唯一的例外。
   * 只在内存里；外壳按账号重建，换了账号就没有了。
   */
  const owesChoice = useRef(false);
  /** 补选时用户正在记，没有换；等用户用完再读一次。 */
  const choiceWaits = useRef(false);
  /**
   * 这一页最后读到或写进副本的当前展会。副本里已经不是它，说明别的标签页切换过，那才是最后选的：
   * 这一页安静地重新读取时只更新资料，不能把自己旧的当前展会写回去（QA D-4）。
   */
  const copyCurrentId = useRef<string | null>(null);

  // 打开时没读到：自动再读，和回到前台一样是安静的，出错页不闪成“正在读取…”。
  const retry = useRetryRead(
    useCallback(() => {
      silent.current = true;
      setAttempt((value) => value + 1);
    }, []),
  );

  const statusRef = useRef(status);
  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  // 登录恢复了（本机账号，或被拒绝以后同一个人重新登录）：马上安静地读一次，不等退避。
  // 第一次还没读完时不能安静：这次会作废正在进行的那一次，自己再失败就没人显示结果、也没人再读了。
  const confirmed = useRef(loginConfirmed);
  useEffect(() => {
    if (loginConfirmed && !confirmed.current) {
      silent.current = statusRef.current !== "loading";
      setAttempt((value) => value + 1);
    }
    confirmed.current = loginConfirmed;
  }, [loginConfirmed]);

  useEffect(() => {
    const ticket = ++generation.current;
    const stale = () => ticket !== generation.current;
    const quiet = silent.current;
    silent.current = false;
    const recovering = quiet && retry.waiting();
    (async () => {
      try {
        // 本机账号第一次打开：登录还没恢复，读 `/me` 只会等满时限，直接用手机上的副本。
        if (attempt === 0 && !confirmed.current)
          throw new ApiError(FAILURE_TEXT.network, 0, undefined, SESSION_UNREACHABLE);
        // 自动再读时先只读 `/me`：没恢复时每次只发一个请求。读到了就丢掉共用的那次成员身份读取，
        // 它可能是断网时发出、还在等超时的（`api-client.ts`），下面两个请求会跟着它失败。
        const probed = recovering ? ((await apiRequest("/me")) as Me) : null;
        if (stale()) return;
        if (probed) resetMembership();
        const [meBody, profile, page] = await Promise.all([
          probed ?? (apiRequest("/me") as Promise<Me>),
          apiRequest("/profile") as Promise<{
            last_exhibition_id: string | null;
            sender_name?: string;
          }>,
          apiRequest(`/exhibitions?limit=${SHELL_EXHIBITION_LIMIT}`) as Promise<ExhibitionPage>,
        ]);
        if (stale()) return;
        // 回到前台的重新读取：用户在本次使用中选的展会不能被选择规则改掉（规则只在外壳加载时用一次），
        // 所以以界面上的当前展会为准，只更新它的资料；它已被删除或没有权限时才重新按规则选。
        const serverLastId = profile.last_exhibition_id;
        const lastId = (quiet && currentIdRef.current) || serverLastId;
        let candidates = page.items;
        // 补选和正常打开一样，用服务器记的“最近打开”，所以它也要读到。
        for (const id of owesChoice.current ? [lastId, serverLastId] : [lastId]) {
          if (!id || candidates.some((item) => item.id === id)) continue;
          // “最近打开”的展会不在第一页：先单独读取，选择规则第 1 条要看它是否在展期内。
          // 读不到（已删除或无权限）时当作没打开过。
          const last = await (apiRequest(`/exhibitions/${id}`) as Promise<Exhibition>).catch(
            () => null,
          );
          if (stale()) return;
          if (last) candidates = [...candidates, last];
        }
        const now = new Date();
        const choose = (id: string | null) =>
          chooseCurrentExhibition(
            candidates,
            candidates.some((item) => item.id === id) ? id : null,
            now,
          );
        const kept = quiet
          ? candidates.find((item) => item.id === currentIdRef.current)
          : undefined;
        let choice = kept ? { id: kept.id as string | null, changed: false } : choose(lastId);
        let keeps = Boolean(kept);
        choiceWaits.current = false;
        // 欠的那一次。读的时候用户可能已经自己换了展会（`switchExhibition` 会清掉），所以读完才看。
        if (kept && owesChoice.current) {
          const today = choose(serverLastId);
          const running = candidates.filter((item) => isInDates(item, now));
          // 换成今天的那一个；有几个在展期内、选不出来时清空，请用户选（和正常打开一样）。今天一个都没有就不动。
          const better =
            running.length > 0 &&
            (today.id === null ||
              (today.id !== kept.id && running.some((item) => item.id === today.id)));
          // 打的字点“存下来”时、名片拍完时才取当前展会，录音和没存进手机的也还在：这时换会记到别的展会去。
          choiceWaits.current =
            better && (pageInUse() || customerOpen() || getUnsaved().length > 0);
          if (better && !choiceWaits.current) {
            choice = today;
            keeps = false;
          }
        }
        owesChoice.current = choiceWaits.current;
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
        setSenderName(typeof profile.sender_name === "string" ? profile.sender_name : null);
        setError("");
        setOffline(false);
        setStatus("ready");
        retry.done();
        const fresh: ShellSnapshot = {
          me: meBody,
          exhibitions: candidates,
          // 等用户选的时候留着服务器记的那个：还没选就断网重开时，仍然能记（PO 2027-01-01）。
          currentId: chosen?.id ?? serverLastId,
        };
        void updateMeta<ShellSnapshot>(
          snapshotKey(userId),
          (saved) => {
            if (!keeps || saved.currentId === copyCurrentId.current) {
              copyCurrentId.current = fresh.currentId;
              return fresh;
            }
            // 别的标签页切换过：留着它选的。它可能不在这次读到的清单里，资料也留着，不然打开后不能记。
            const theirs = saved.exhibitions.filter(
              (item) =>
                item.id === saved.currentId && !candidates.some((row) => row.id === item.id),
            );
            return {
              ...fresh,
              exhibitions: [...candidates, ...theirs],
              currentId: saved.currentId,
            };
          },
          fresh,
        ).catch(() => undefined);
      } catch (err) {
        if (stale()) return;
        if (quiet) {
          // 打开以后读到过：页面上的数据可用，等下次回到前台。一直没读到：接着按退避再读。
          if (recovering) retry.failed(err);
          return;
        }
        // 离线打开：用手机上存的外壳数据，记录照常可用；内容存在手机上，联网后上传（EA-08）。
        if (offlineFailure(err)) {
          const cached = await getMeta<ShellSnapshot>(snapshotKey(userId)).catch(() => null);
          if (stale()) return;
          // 手机上的副本按账号存；里面的人对不上就不用，宁可说没读到。
          if (cached?.me.user_id === userId) {
            // 和正常打开用同一套规则：昨天的展会结束了、今天的已经开始，不能还记到昨天的里去。选不出来时
            // 保持原来的（PO 2027-01-01）：这时换不了展会，没有当前展会就不能记；连上以后再请用户选。
            // 这里不写回服务器。
            const now = new Date();
            const id =
              chooseCurrentExhibition(cached.exhibitions, cached.currentId, now).id ??
              cached.currentId;
            const chosen = cached.exhibitions.find((item) => item.id === id) ?? null;
            owesChoice.current = !chosen || !isInDates(chosen, now);
            copyCurrentId.current = cached.currentId;
            setMe(cached.me);
            setExhibitions(cached.exhibitions);
            setCurrent(chosen);
            setError("");
            setOffline(true);
            setStatus("ready");
            retry.failed(err);
            return;
          }
        }
        setError(readFailureText(err));
        setStatus("error");
        retry.failed(err);
      }
    })();
    return () => {
      generation.current += 1;
    };
  }, [userId, attempt, retry]);

  /**
   * 同步引擎读 `/me` 时读到的数据去向（EA-17 验收 8）。外壳自己只在加载和回到前台时读 `/me`；应用一直
   * 开着（例如离线打开、之后恢复联网）时，同步已经按新的配置把内容发出去，这里还是旧的，下一次录音或
   * 拍名片前就不会再出说明。所以同步读到不一样的就换上，手机上存的那份外壳数据也跟着改（离线打开时用它）。
   *
   * 只换 `data_flow` 这一项，内容相同时不动：`me` 换成新对象会让依赖它的页面白白重画。
   * 正在录的那一段不受影响：`CaptureFlow` 只在打开时看一次要不要出说明。
   */
  const learnDataFlow = useCallback(
    (flow: DataFlow) => {
      const changed = (old: Me) => JSON.stringify(old.data_flow) !== JSON.stringify(flow);
      setMe((old) => (old && changed(old) ? { ...old, data_flow: flow } : old));
      void updateMeta<ShellSnapshot>(snapshotKey(userId), (saved) => ({
        ...saved,
        me: { ...saved.me, data_flow: flow },
      })).catch(() => undefined);
    },
    [userId],
  );

  const reload = useCallback(() => {
    retry.done(); // 用户自己点了：取消排着的自动再读，这次又失败时重新从 5 秒数起
    silent.current = false;
    setStatus("loading");
    setAttempt((value) => value + 1);
  }, [retry]);

  // 页面回到前台时重新读取当前展会（EA-20 第 6 条）：别的设备可能切换了展会、改了日期或删除了展会。
  // 走和首次读取同一套选择规则；首次读取还没完成时不插手，没读到时由 `useRetryRead` 负责。
  useOnForeground(() => {
    if (statusRef.current !== "ready" || retry.waiting()) return;
    silent.current = true;
    setAttempt((value) => value + 1);
  });

  // 补选在等用户记完：用完了安静地再读一次，按那时读到的决定。
  const unsaved = useUnsaved().length > 0;
  const pageBusy = usePageInUse();
  const adding = useAnyCustomerOpen();
  const inUse = pageBusy || adding || unsaved;
  useEffect(() => {
    if (inUse || !choiceWaits.current) return;
    choiceWaits.current = false;
    silent.current = true;
    setAttempt((value) => value + 1);
  }, [inUse]);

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
        owesChoice.current = false; // 用户自己选了，以这个为准
        // 手机上的副本也跟着改：下次打开时没有网络或登录还没恢复，就用它，不能回到切换前的展会（QA D-3）。
        // 展会可能不在副本的清单里（刚新建、从“加载更多”或客户链接来的），资料一起放进去，不然打开后没有
        // 当前展会，不能记。写不进去不影响切换。
        copyCurrentId.current = row.id;
        void updateMeta<ShellSnapshot>(snapshotKey(userId), (saved) => ({
          ...saved,
          exhibitions: [...saved.exhibitions.filter((item) => item.id !== row.id), row],
          currentId: row.id,
        })).catch(() => undefined);
        setCurrent(row);
        setError("");
        return true;
      } catch (err) {
        if (ticket === switchGeneration.current) setError(readFailureText(err));
        return false;
      }
    },
    [current, exhibitions, userId],
  );

  const upsertExhibition = useCallback(
    (row: Exhibition) => {
      const replace = (old: Exhibition[]) => old.map((item) => (item.id === row.id ? row : item));
      setExhibitions((old) =>
        old.some((item) => item.id === row.id) ? replace(old) : [row, ...old],
      );
      setCurrent((old) => (old?.id === row.id ? row : old));
      // 用副本打开时按日期选展会，所以在这里改的日期也要写进副本（架构师 2027-01-01）。只换已有的那一行，
      // 不动当前展会；新建的由随后的切换放进去。写不进去不影响保存。
      void updateMeta<ShellSnapshot>(snapshotKey(userId), (saved) => ({
        ...saved,
        exhibitions: replace(saved.exhibitions),
      })).catch(() => undefined);
    },
    [userId],
  );

  const signOut = useCallback(async () => {
    signingOutRef.current = true;
    const { failure, offline } = await signOutWithStatus();
    if (failure) {
      signingOutRef.current = false;
      return failure;
    }
    await afterSignOut(offline);
    return null;
  }, [afterSignOut, signingOutRef]);

  const currentId = current?.id ?? null;
  const counts = useExhibitionCounts(currentId, offline);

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
      userId,
      email,
      exhibitions,
      current,
      switchExhibition,
      upsertExhibition,
      counts,
      offline,
      senderName,
      noteSenderName: setSenderName,
      switcherOpen,
      setSwitcherOpen,
      signOut,
      refused,
      goLogin,
    }),
    [
      status,
      error,
      reload,
      me,
      userId,
      email,
      exhibitions,
      current,
      switchExhibition,
      upsertExhibition,
      counts,
      offline,
      senderName,
      switcherOpen,
      signOut,
      refused,
      goLogin,
    ],
  );
  return (
    <ShellContext.Provider value={value}>
      <DeviceQueueProvider
        base={base}
        ownerId={userId}
        reloadAccount={status === "error" ? reload : undefined}
        fromSnapshot={offline}
        loginStamp={loginStamp}
        onDataFlow={learnDataFlow}
      >
        {children}
        <UnsavedCaptureHost userId={userId} />
      </DeviceQueueProvider>
    </ShellContext.Provider>
  );
}

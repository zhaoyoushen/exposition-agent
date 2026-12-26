"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/auth-provider";
import { setFlashNotice } from "@/lib/flash-notice";
import { forgetJoins, pendingJoin, startJoin, type JoinResult } from "@/lib/join-in-flight";
import { clearSignup, peekSignup, setPrefillEmail, subscribeSignup } from "@/lib/pending-signup";
import { signOutThisDevice } from "@/lib/sign-out";
import { getSupabase } from "@/lib/supabase";
import {
  acceptInvite,
  previewInvite,
  readCurrentTeam,
  tokenFromText,
  type FailureReason,
  type InviteCheck,
  type InviteRejection,
} from "@/lib/team-api";
import { JoinView, type AwaitingBanner, type JoinLocal, type JoinViewState } from "./join-view";
import { DeviceQueueProvider, useOptionalDeviceQueue } from "../device/device-queue";
import { LogoutSheet } from "../device/logout-flow";

/** 邀请令牌在本标签页 sessionStorage 里的键；得到最终结果或用户选“不加入”后清除（ADR 0014 第 8 节）。 */
export const PENDING_INVITE_KEY = "pending-invite-token";

/** 拒绝的原因句（D4 提示条的第二句，和拒绝页的说法一致）。 */
function rejectionReason(rejection: InviteRejection): string {
  if (rejection.kind === "invalid") return "这个邀请链接用不了，它可能已经过期。";
  if (rejection.kind === "has_customer_data") return "你现在的团队里还有客户资料或记录。";
  return "你所在的团队还有其他成员，需要原团队管理员先把你移除。";
}

/**
 * 核对之后在哪种上下文里解释结果（states.md §8.1 流程第 2、4 步）：
 * - open：打开 /join 或粘贴链接后的第一次核对；
 * - after-unclear：点“加入”后没有明确结果，自动重新核对，或 15-07 点“重新确认”；
 * - decline-after-unclear：15-07 状态下点“不加入”，也要先核对（可能已经加入了）。
 */
type CheckContext = "open" | "after-unclear" | "decline-after-unclear";

/**
 * /join 的流程控制（EA-03b）：
 *
 * 1. 读取链接 `#t=` 片段里的令牌 → 存进本标签页 sessionStorage 并从地址栏去掉；
 * 2. 未登录：显示 15-14；从邀请页注册、需要确认邮箱时显示 15-15（邮箱和密码只在内存里）；
 * 3. 已登录：只调用**预览**（/invites/preview），显示确认页；**只有用户点“加入”才调用接受**，
 *    不自动接受、不加“已确认”参数（架构师约束 3）；
 * 4. 接受返回 200、404、两种 409 直接按结果显示；其余（没有回应、超时、任何 5xx）结果不明确，
 *    立即自动重新预览：已是成员→加入成功；可以加入→留在确认页提示没加入成功；
 *    预览也失败→15-07“没能确认是否加入成功”。任何情况下都不自动重新提交接受（第 15、16 条）。
 *
 * 令牌的生命周期（约束 6、7）：预览到确认之间一直留在 sessionStorage（刷新、加入中关掉再打开都能
 * 重新核对，第 17 条）；得到最终结果（加入成功、已是成员、链接失效、两种拒绝）或用户选
 * “不加入”/“回到首页”时清除；“换一个账号”时保留。令牌只放请求体，不进地址和 localStorage。
 */
/**
 * 邀请页外层：登录后装上本机待上传队列（EA-08），确认页据此拦住“加入”（15-10 至 15-13）、
 * “换一个账号”遇到本机内容时走 §8.2 的面板。队列这里只读数量和放弃，不读 `/me`
 * （同步引擎在本机没有这个账号的内容时什么都不做；有内容的人本来就有团队）。
 */
export function JoinPage() {
  const { session } = useAuth();
  const userId = session?.user.id ?? null;
  return (
    <DeviceQueueProvider
      key={userId ?? "signed-out"}
      base={userId ? { userId, teamId: "", teamName: "", epoch: "", exhibition: null } : null}
    >
      <JoinFlow />
    </DeviceQueueProvider>
  );
}

function JoinFlow() {
  const router = useRouter();
  const { session, loading } = useAuth();
  const held = useSyncExternalStore(subscribeSignup, peekSignup, () => null);
  // undefined：还没读过地址栏和 sessionStorage；null：没有令牌。
  const [token, setToken] = useState<string | null | undefined>(undefined);
  // 已登录后的流程状态；null 表示还没开始核对。
  const [flow, setFlow] = useState<JoinViewState | null>(null);
  const [awaiting, setAwaiting] = useState<{ busy: boolean; banner?: AwaitingBanner }>({
    busy: false,
  });
  // 这一轮核对针对的是谁、哪个令牌：账号或令牌变了（例如另一个标签页换了账号）就重新核对。
  const checkedFor = useRef<string | null>(null);
  // 防连点：接受请求在路上时，第二次点击不再发请求（第 9 条）。
  const accepting = useRef(false);
  // 令牌的“代”：地址栏里换了令牌（hashchange）或粘贴了新链接时加一。请求发出时记下当时的代，
  // 回来时代已经变了，说明它属于旧令牌，丢掉结果，不能覆盖新令牌的页面（QA D1）。
  const generation = useRef(0);
  const tokenRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  useEffect(() => {
    const fromHash = tokenFromText(window.location.hash);
    if (fromHash) {
      sessionStorage.setItem(PENDING_INVITE_KEY, fromHash);
      // 片段里的令牌不留在地址栏和浏览历史里。
      window.history.replaceState(null, "", window.location.pathname);
    }
    // 地址栏和 sessionStorage 只能在浏览器里读，服务端渲染时没有，所以放在挂载后的 effect 里。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setToken(fromHash ?? sessionStorage.getItem(PENDING_INVITE_KEY));
  }, []);

  // 离开 /join 时清掉内存里的邮箱和密码（第 26 条）不在这里做：卸载后的清理晚于新页面的第一次绘制，
  // 极快地后退会回到还拿着密码的等待页（S8）。改由根布局里常驻的 SignupRouteGuard 在路由变化时、
  // 新页面绘制之前清掉（架构师 2026-12-23 对第 26 条的细化）。

  // 同一个标签页里再打开邀请链接（/join#t=新令牌）只改 # 后面的部分，页面不重新加载，
  // 挂载时读令牌的 effect 不会再跑，所以监听 hashchange（QA D1）。
  // - 读出新令牌后和首次打开一样：存进本标签页 sessionStorage、从地址栏去掉片段，清掉旧的
  //   结果和出错，由下面“已登录就核对”的 effect 用预览重新核对。不会调用接受。
  // - 去掉片段用 replaceState，它不触发 hashchange，所以不会循环，也不会核对第二次。
  // - 片段为空或取不到令牌、或者还是同一个令牌：不发请求，页面保持原样（片段照样去掉）。
  useEffect(() => {
    const onHashChange = () => {
      const value = tokenFromText(window.location.hash);
      if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
      if (!value || value === tokenRef.current) return;
      sessionStorage.setItem(PENDING_INVITE_KEY, value);
      generation.current += 1;
      accepting.current = false;
      checkedFor.current = null;
      setFlow(null);
      setToken(value);
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  const finish = useCallback(() => sessionStorage.removeItem(PENDING_INVITE_KEY), []);

  /**
   * 确认页出现时“我现在在哪个团队”的 id（D4，QA EA-QA-19 F1，架构师 2026-12-23 规则 2）：加入结果不明确、
   * 预览又说不了话（例如管理员刚生成了新链接，旧令牌失效）时，比较前后两次的团队 id 判断有没有加入。
   * 按账号和令牌记：换了账号或令牌就作废。null 表示“没有团队”，这也是一个答案。
   */
  const teamBefore = useRef<{ key: string; id: string | null } | null>(null);
  /**
   * 点“加入”那一刻手里已有的“加入之前的团队”（快照）。之后的核对只用它：确认页的读取如果在接受
   * 已经发出之后才回来，读到的可能已经是加入后的团队，不能当“之前”（会把已加入误判成没加入）。
   * 点“加入”时还没读到就是 null，按结果表的兜底，“其他”几行一律“没能确认”（架构师允许的做法）。
   */
  const joinBefore = useRef<{ key: string; id: string | null } | null>(null);
  // 已经发出的接受请求个数：团队读取回来时用它判断“读取期间有没有发出接受”。
  const acceptsSent = useRef(0);
  // 确认页上“会删除现在的团队”的值：预览说不了话、团队又没变时，回到确认页要用它。
  const lastDeletes = useRef(false);

  /** 按上下文解释一次预览结果。 */
  const apply = useCallback(
    (result: InviteCheck, context: CheckContext, teamName: string) => {
      switch (result.kind) {
        case "can_join":
          if (context === "decline-after-unclear") {
            // 确认没有加入：按“不加入”离开（15-09 提示条）。
            finish();
            setFlashNotice(`没有加入“${result.teamName}”。链接在有效期内还可以再打开。`);
            router.push("/record");
            return;
          }
          lastDeletes.current = result.deletesCurrentTeam;
          setFlow({
            kind: "confirm",
            teamName: result.teamName,
            deletesCurrentTeam: result.deletesCurrentTeam,
            phase: "idle",
            banner: context === "after-unclear" ? { kind: "not-joined" } : undefined,
          });
          return;
        case "already_member":
          finish();
          // 打开链接时已是成员 → 15-08；加入后结果不明确、核对发现已是成员 → 加入成功 14-03。
          setFlow(
            context === "open"
              ? { kind: "already_member", teamName: result.teamName }
              : { kind: "joined", teamName: result.teamName },
          );
          return;
        case "unclear":
          if (context === "open")
            setFlow({
              kind: "check-failed",
              reason: result.reason,
              rateLimited: result.rateLimited,
            });
          else
            setFlow((current) =>
              current?.kind === "confirm"
                ? {
                    ...current,
                    phase: "idle",
                    // “不加入”前的核对还是失败：留在本页，横幅不变（流程第 4 步）。
                    banner:
                      context === "decline-after-unclear" && current.banner?.kind === "unclear"
                        ? current.banner
                        : { kind: "unclear", reason: result.reason },
                  }
                : current,
            );
          return;
        default:
          // 链接失效、两种拒绝：最终结果，令牌清掉，显示对应页面（没有“加入”按钮）。
          finish();
          setFlow(
            result.kind === "invalid"
              ? result
              : { ...result, teamName: result.teamName || teamName },
          );
      }
    },
    [finish, router],
  );

  /** 读当前团队的 id，记作“加入之前”（确认页出现时、点“加入”还没有记下时）。失败时不记。 */
  const rememberTeam = useCallback(async (key: string) => {
    // 架构师规则：读取必须在接受发出之前完成才算“加入之前”。读取期间发出了接受（计数变了），
    // 回来的结果可能已经是加入后的团队，丢掉不记。
    const sentBefore = acceptsSent.current;
    const team = await readCurrentTeam();
    if (team.kind === "failed" || acceptsSent.current !== sentBefore) return;
    teamBefore.current = { key, id: team.kind === "in" ? team.id : null };
  }, []);

  /**
   * 加入结果不明确之后的判断（架构师 2026-12-23 的结果表；条件 1：不明确绝不说成“没加入”）：
   *
   * | 新的预览 | 团队读取 | 结论 |
   * |---|---|---|
   * | 已是成员 | 不需要 | 已加入 |
   * | 可以加入 | 不需要 | 没加入 |
   * | 其他（链接失效、拒绝、预览失败） | 团队 id 和加入前不同 | 已加入 |
   * | 其他 | 和加入前相同，或仍然没有团队 | 没加入 |
   * | 其他 | 读取失败，或没有加入前的记录 | 没能确认 |
   *
   * 返回给页面用的预览结果（`page`，按原来的 apply 显示）和给提示条的结论（`result`）。
   * 为什么不按团队名比较：名字不唯一，自己的团队和 A 同名时会误报“已加入”。
   */
  const verify = useCallback(
    async (
      value: string,
      teamName: string,
      key: string,
    ): Promise<{ page: InviteCheck; result: JoinResult }> => {
      const before = joinBefore.current?.key === key ? joinBefore.current : null;
      // 预览和团队读取同时发（都是只读、没有副作用）：断网时最多等一个 8 秒的超时，
      // 不是两个先后相加（EA-20，03b-17 在 CI 上暴露的等待时间）。团队读取只在预览说不清时才用。
      const teamRead = before ? readCurrentTeam() : null;
      const preview = await previewInvite(value);
      if (preview.kind === "already_member")
        return {
          page: preview,
          result: { kind: "joined", teamName: preview.teamName || teamName },
        };
      if (preview.kind === "can_join")
        return { page: preview, result: { kind: "not_joined", teamName } };
      const now = teamRead ? await teamRead : null;
      if (!before || !now || now.kind === "failed") {
        const reason: FailureReason =
          now?.kind === "failed"
            ? now.reason
            : preview.kind === "unclear"
              ? preview.reason
              : "unreadable";
        return { page: { kind: "unclear", reason }, result: { kind: "unknown", teamName } };
      }
      const nowId = now.kind === "in" ? now.id : null;
      if (nowId !== before.id)
        return {
          page: { kind: "already_member", teamName },
          result: { kind: "joined", teamName },
        };
      // 团队没变：确实没加入。预览失败时回到确认页（“没加入成功”横幅）；预览给了拒绝原因时照原样显示。
      if (preview.kind === "unclear")
        return {
          page: { kind: "can_join", teamName, deletesCurrentTeam: lastDeletes.current },
          result: { kind: "not_joined", teamName },
        };
      return {
        page: preview,
        result: { kind: "not_joined", teamName, reason: rejectionReason(preview) },
      };
    },
    [],
  );

  // D4：A 的结果（浮动提示条）。只给发起加入的那个账号看（架构师条件 2）。
  const [joinNotice, setJoinNotice] = useState<JoinResult | null>(null);
  const userIdRef = useRef<string | null>(null);

  const check = useCallback(
    async (value: string, context: CheckContext, teamName = "") => {
      const started = generation.current;
      if (context === "open") setFlow({ kind: "checking" });
      else
        setFlow((current) =>
          current?.kind === "confirm" ? { ...current, phase: "rechecking" } : current,
        );
      // D4：同一标签页里加入另一个团队的请求还在路上，先等它有结果，再核对这个链接（不自动接受）。
      const owner = userIdRef.current;
      const earlier = context === "open" && owner ? pendingJoin(owner) : null;
      const earlierResult = earlier ? await earlier : null;
      if (started !== generation.current) return;
      // 打开链接时只看预览；结果不明确之后（重新确认、“不加入”前的核对）按结果表判断。
      const result =
        context === "open"
          ? await previewInvite(value)
          : (await verify(value, teamName, `${owner}:${value}`)).page;
      // 等待期间换了令牌：这是旧令牌的结果，丢掉。
      if (started !== generation.current) return;
      apply(result, context, teamName);
      // 确认页出现时记下现在的团队 id（不等它，失败也不影响页面）。
      if (result.kind === "can_join" && userIdRef.current)
        void rememberTeam(`${userIdRef.current}:${value}`);
      if (earlierResult && userIdRef.current === owner) setJoinNotice(earlierResult);
    },
    [apply, verify, rememberTeam],
  );

  // 已登录、有令牌：核对一次（换账号或换令牌后重新核对）。发现已登录就清掉内存里的邮箱和密码。
  const userId = session?.user.id ?? null;
  useEffect(() => {
    // 换了账号（或退出）：丢掉上一个账号正在路上的加入和它的结果提示（D4 条件 2）。
    if (!loading && userIdRef.current !== userId) {
      if (userIdRef.current !== null) {
        forgetJoins();
        setJoinNotice(null);
      }
      userIdRef.current = userId;
    }
  }, [loading, userId]);
  useEffect(() => {
    if (loading || !userId) return;
    clearSignup();
    if (!token) return;
    const key = `${userId}:${token}`;
    if (checkedFor.current === key) return;
    checkedFor.current = key;
    void check(token, "open");
  }, [loading, userId, token, check]);

  // 退出（换一个账号）后重置流程，下次登录重新核对。
  useEffect(() => {
    if (loading || userId) return;
    checkedFor.current = null;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFlow(null);
  }, [loading, userId]);

  // 加入中：浏览器支持时离开前给出系统的离开提示，不保证拦得住（流程第 5 步）。
  const joining = flow?.kind === "confirm" && flow.phase === "joining";
  useEffect(() => {
    if (!joining) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [joining]);

  // ---- 本机有没上传的内容（EA-03b 第 18、19 条，PO e661）----
  const queue = useOptionalDeviceQueue();
  const localCount = queue
    ? queue.counts.pending + queue.counts.rejected + queue.counts.blocked
    : 0;
  const [localStep, setLocalStep] = useState<JoinLocal["step"]>("idle");
  const [localBusy, setLocalBusy] = useState(false);
  const [failedRemaining, setFailedRemaining] = useState<number | null>(null);
  const [switchWithLocal, setSwitchWithLocal] = useState(false);
  // “去同步，先不加入”之后数量变成 0：重新核对一次（同步上去的内容已经成为现在团队里的记录，
  // 按现有流程显示拒绝页 14-05，这是预期结果），不直接放开“加入”。
  useEffect(() => {
    if (localStep !== "syncing" || localCount > 0 || !token) return;
    void Promise.resolve().then(() => {
      setLocalStep("idle");
      void check(token, "open");
    });
  }, [localStep, localCount, token, check]);

  /**
   * 点“加入”：接受 → 结果不明确时自动重新核对（第 15 条，不重新提交）。
   *
   * 不管页面是否还停在这个链接上都要算出结论（D4）：同一标签页可能已经打开了另一个链接 B，
   * B 的页面在等这个结论告诉用户（join-in-flight.ts）。地址栏换了令牌时这里不再改页面，
   * 只把结论交给登记处；令牌不交出去（条件 3）。
   */
  const join = useCallback(async () => {
    if (accepting.current || !token || flow?.kind !== "confirm" || !userId) return;
    accepting.current = true;
    const started = generation.current;
    const stillHere = () => started === generation.current;
    const teamName = flow.teamName;
    const settle = startJoin(userId);
    let result: JoinResult = { kind: "unknown", teamName };
    setFlow({ ...flow, phase: "joining", banner: undefined });
    try {
      // 接受不等任何团队读取（EA-20，03b-17）：只用点“加入”这一刻已经读到的“加入之前的团队”。
      const key = `${userId}:${token}`;
      joinBefore.current = teamBefore.current?.key === key ? teamBefore.current : null;
      acceptsSent.current += 1; // 在请求发出之前标记
      const outcome = await acceptInvite(token);
      if (outcome.kind === "unclear") {
        // 结果不明确：立即自动重新核对，不重新提交（第 15 条）。核对也失败 → 不确定（条件 1）。
        if (stillHere())
          setFlow((current) =>
            current?.kind === "confirm" ? { ...current, phase: "rechecking" } : current,
          );
        const verdict = await verify(token, teamName, key);
        result = verdict.result;
        if (stillHere()) apply(verdict.page, "after-unclear", teamName);
        return;
      }
      const name = outcome.kind === "joined" || outcome.kind === "invalid" ? "" : outcome.teamName;
      result =
        outcome.kind === "joined"
          ? { kind: "joined", teamName: outcome.teamName || teamName }
          : { kind: "not_joined", teamName: name || teamName, reason: rejectionReason(outcome) };
      // 加入请求在路上时地址栏换了令牌：旧令牌的结果不再显示在页面上，新令牌在等这个结论。
      if (!stillHere()) return;
      finish();
      setFlow(
        outcome.kind === "joined"
          ? { kind: "joined", teamName: outcome.teamName || teamName }
          : outcome.kind === "invalid"
            ? outcome
            : { ...outcome, teamName: outcome.teamName || teamName },
      );
    } finally {
      settle(result);
      // 旧令牌的请求结束时不动新令牌的防连点标记。
      if (stillHere()) accepting.current = false;
    }
  }, [token, flow, userId, apply, finish, verify]);

  const leave = useCallback(
    (notice: string | null) => {
      // “不加入”和“回到首页”：清令牌、不调用任何接口、回已登录首页；链接不作废（约束 6）。
      finish();
      if (notice) setFlashNotice(notice);
      router.push("/record");
    },
    [finish, router],
  );

  const local: JoinLocal | undefined = queue
    ? {
        count: localCount,
        step: localStep,
        busy: localBusy,
        failedRemaining,
        setStep: (step) => {
          setFailedRemaining(null);
          setLocalStep(step);
        },
        onSyncFirst: () => {
          setLocalStep("syncing");
          void queue.syncNow();
        },
        onDiscardAndJoin: () => {
          void (async () => {
            setLocalBusy(true);
            const result = await queue.discard();
            setLocalBusy(false);
            if (!result.ok) {
              setFailedRemaining(result.remaining);
              return;
            }
            setFailedRemaining(null);
            setLocalStep("idle");
            await join();
          })();
        },
      }
    : undefined;

  const state: JoinViewState =
    loading || token === undefined
      ? { kind: "opening" }
      : !session
        ? held
          ? { kind: "awaiting-email", email: held.email, ...awaiting }
          : { kind: "signed-out" }
        : !token
          ? flow && flow.kind !== "checking"
            ? flow
            : { kind: "no-token" }
          : (flow ?? { kind: "checking" });

  return (
    <>
      <JoinView
        state={state}
        local={local}
        onSwitchWithLocal={() => setSwitchWithLocal(true)}
        accountEmail={session?.user.email ?? null}
        onRetryCheck={() => token && void check(token, "open")}
        onRecheck={() => {
          if (token && flow?.kind === "confirm") void check(token, "after-unclear", flow.teamName);
        }}
        onJoin={() => void join()}
        onDecline={() => {
          if (flow?.kind !== "confirm" || flow.phase !== "idle") return;
          if (flow.banner?.kind === "unclear" && token) {
            void check(token, "decline-after-unclear", flow.teamName);
            return;
          }
          leave(`没有加入“${flow.teamName}”。链接在有效期内还可以再打开。`);
        }}
        onBack={() => leave(null)}
        onPaste={async (text) => {
          const value = tokenFromText(text);
          if (!value) {
            setFlow({ kind: "invalid" });
            return;
          }
          sessionStorage.setItem(PENDING_INVITE_KEY, value);
          generation.current += 1;
          checkedFor.current = userId ? `${userId}:${value}` : null;
          setToken(value);
          await check(value, "open");
        }}
        joinNotice={joinNotice}
        onDismissJoinNotice={() => setJoinNotice(null)}
        onSwitchAccount={async () => {
          // 只退出这个浏览器（scope: local），不让这个账号在别的设备上掉线；令牌留在 sessionStorage。
          // 本机有没上传的内容时走 §8.2 的面板（onSwitchWithLocal），不会走到这里。
          clearSignup();
          forgetJoins();
          setJoinNotice(null);
          await getSupabase().auth.signOut({ scope: "local" });
        }}
        onConfirmedLogin={async () => {
          if (!held || awaiting.busy) return;
          setAwaiting({ busy: true });
          try {
            const { error } = await getSupabase().auth.signInWithPassword({
              email: held.email,
              password: held.password,
            });
            if (error) {
              setAwaiting({ busy: false, banner: loginBanner(error) });
              return;
            }
            // 登录成功：立即清掉内存里的邮箱和密码；会话由 AuthProvider 收到后进入核对。
            clearSignup();
            setAwaiting({ busy: false });
          } catch {
            setAwaiting({ busy: false, banner: { kind: "error", reason: "network" } });
          }
        }}
        onReRegister={() => {
          if (!held) return;
          setPrefillEmail(held.email);
          clearSignup();
          router.push("/register?next=/join");
        }}
      />
      {switchWithLocal ? (
        <LogoutSheet
          open
          variant="switch"
          onClose={() => setSwitchWithLocal(false)}
          signOut={async () => {
            clearSignup();
            forgetJoins();
            setJoinNotice(null);
            const failure = await signOutThisDevice();
            if (!failure) setSwitchWithLocal(false);
            return failure;
          }}
        />
      ) : null}
    </>
  );
}

/** 15-15 点“我已确认，登录”被拒绝时的横幅：未确认（黄）、登录被拒绝（红，带“去登录”）、连接出错。 */
export function loginBanner(error: {
  code?: string;
  message?: string;
  status?: number;
  name?: string;
}): AwaitingBanner {
  const message = error.message ?? "";
  if (error.code === "email_not_confirmed" || /Email not confirmed/i.test(message))
    return { kind: "unconfirmed" };
  if (error.code === "invalid_credentials" || /Invalid login/i.test(message))
    return { kind: "rejected" };
  const reason: FailureReason =
    error.name === "AuthRetryableFetchError" || !error.status ? "network" : "server";
  return { kind: "error", reason };
}

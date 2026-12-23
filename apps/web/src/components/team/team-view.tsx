"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Banner, BannerAction } from "@/components/ui/banner";
import { ActionBar } from "@/components/ui/action-bar";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cx } from "@/components/ui/cx";
import { Sheet } from "@/components/ui/sheet";
import { AppPage, BackBar } from "@/components/shell/app-page";
import { ApiError } from "@/lib/api-client";
import { useDocumentTitle } from "@/lib/use-document-title";
import {
  FAILURE_TEXT,
  RECHECK_TEXT,
  failureReason,
  type FailureReason,
  shortDate,
  type InviteStatus,
  type Member,
  type MemberList,
} from "@/lib/team-api";

/**
 * 团队成员页（docs/ux/states.md 第 8 节，样稿 14-01 至 14-15）。
 *
 * 纯展示 + 面板状态：数据和接口调用由 TeamPage 注入（actions），/dev/team 预览页用假数据渲染
 * 同一组件。按钮能不能点只看接口返回的 can_* 能力位，前端不推算权限；禁用的操作写明原因。
 *
 * EA-03b 补充：
 * - 作废链接（14-11）、已有有效链接时生成新链接（14-12）、把自己降为成员（14-13）先在
 *   **同一个面板**里换成确认内容（“二次确认的共同规则”）；给别人改角色不确认；
 * - 失败分“明确的拒绝”（4xx：显示原因）和“结果不明确”（没有回应、超时、5xx）：这几个操作
 *   没有回执，结果不明确时先刷新（邀请状态或成员列表）再决定——刷新后发现已经成功就按成功处理；
 *   刷新也失败时横幅“没能确认是否 X 成功”，主按钮“重新确认”只再刷新，不重新提交（第 20 条）；
 * - 管理员的“邀请同事加入”固定在底部操作栏；普通成员不显示按钮，只显示说明。
 */
export type TeamActions = {
  createInvite: () => Promise<{ link: string; expires_at: string }>;
  revokeInvite: () => Promise<void>;
  setRole: (member: Member, role: Member["role"]) => Promise<void>;
  remove: (member: Member) => Promise<void>;
  /** 重新读取邀请状态（结果不明确时用来判断生成/作废有没有成功），同时更新页面上的数据。 */
  refreshInvite: () => Promise<InviteStatus>;
  /** 重新读取成员列表（判断改角色/移除有没有成功），同时更新页面上的数据。 */
  refreshMembers: () => Promise<MemberList>;
  /** 墨色成功提示条（经过刷新确认成功时也用它）。 */
  notify: (text: string) => void;
  /**
   * 操作已经有了结论（例如重试移除得到 404 = 已移除），但成员列表没能重新读取：
   * 页面显示“成员列表可能不是最新的”（D5，EA-20 第 13 条）。
   */
  listStale?: (reason: FailureReason) => void;
};

/**
 * 成员列表可能不是最新的（D5，Designer 2026-12-23）：移除后、或回到前台时重新读取失败。
 * `reloading`：点了“重新读取”，正在读取；`reason`：上一次“重新读取”也失败的原因（显示正文）。
 */
export type StaleList = { reloading: boolean; reason?: FailureReason };

export type TeamSheet =
  | { kind: "closed" }
  | { kind: "invite" }
  /** 14-11：作废现有链接的确认（在邀请面板里换内容）。 */
  | { kind: "confirm-revoke" }
  /** 14-12：已有有效链接时生成新链接的确认。 */
  | { kind: "confirm-new-link" }
  | { kind: "created"; link: string; expires_at: string }
  | { kind: "member"; userId: string }
  /** 14-13：把自己降为成员的确认（在成员详情面板里换内容）。 */
  | { kind: "confirm-demote-self"; userId: string }
  | { kind: "confirm-remove"; userId: string };

/** 面板里一条横幅（同一屏只一条）。 */
type SheetBanner = { title: string; body?: string };

/** 一个提交类操作：怎么提交、失败后怎么刷新判断、成功后怎么显示。 */
type Operation = {
  key: "create" | "revoke" | "role" | "remove";
  submit: () => Promise<void>;
  /** 结果不明确时刷新，返回 true 表示刷新后看到操作已经生效。 */
  verify: () => Promise<boolean>;
  /** 正常成功。 */
  onDone: () => void;
  /** 刷新后确认已经生效（可能和正常成功的显示不同，例如生成链接时明文已经拿不到）。 */
  onVerified: () => void;
  /** 确认没有生效时的横幅。 */
  failText: string;
  /** 刷新也失败时的横幅标题。 */
  unclearTitle: string;
};

type Props = {
  members: MemberList | null;
  invite: InviteStatus | null;
  loadError?: string;
  onReload?: () => void;
  actions: TeamActions;
  /** 预览页用：直接打开某个面板。 */
  initialSheet?: TeamSheet;
  /** 预览页用：面板处于“进行中”（值为操作键，如 remove）。 */
  initialBusy?: string | null;
  /** 预览页用：面板里的横幅。 */
  initialError?: string;
  initialErrorBody?: string;
  /** 预览页用：失败的是哪个操作（create、revoke、role、remove）；只有它的按钮改成“再…一次”。 */
  initialFailed?: string | null;
  /** 预览页用：刷新也失败的状态（主按钮“重新确认”）。 */
  initialUnclear?: string | null;
  /** 成功提示条（墨色，4 秒消失由调用方控制）。 */
  notice?: string;
  /** 列表可能不是最新的：显示黄色横幅和“重新读取”（不重发任何修改请求）。 */
  stale?: StaleList | null;
  onReloadStale?: () => void;
};

export function TeamView({
  members,
  invite,
  loadError,
  onReload,
  actions,
  initialSheet = { kind: "closed" },
  initialBusy = null,
  initialError = "",
  initialErrorBody,
  initialFailed = null,
  initialUnclear = null,
  notice,
  stale = null,
  onReloadStale,
}: Props) {
  useDocumentTitle("团队成员");
  const [sheet, setSheet] = useState<TeamSheet>(initialSheet);
  const [busy, setBusy] = useState<string | null>(initialBusy);
  // 结果不明确、正在刷新判断：按钮写“正在确认…”。
  const [verifying, setVerifying] = useState(false);
  const [banner, setBanner] = useState<SheetBanner | null>(
    initialError ? { title: initialError, body: initialErrorBody } : null,
  );
  // 失败的操作键：只有失败的那个按钮改成“再…一次”。
  const [failed, setFailed] = useState<string | null>(initialFailed);
  // 刷新也失败的操作：主按钮换成“重新确认”（只再刷新，不重新提交）。
  const [unclear, setUnclear] = useState<Operation | null>(null);
  const [unclearKey, setUnclearKey] = useState<string | null>(initialUnclear);
  const [copied, setCopied] = useState(false);
  // “先不…”回到原来内容时，焦点回到刚才点的按钮（二次确认的共同规则）。
  const returnFocus = useRef<string | null>(null);
  // 面板关上后焦点回到哪里（EA-20 第 15 条）：成员面板回到原来那一行，行已经不在（移除成功）时
  // 回到页面标题；邀请面板回到“邀请同事加入”。原生 dialog 只会把焦点还给打开它之前的元素——
  // 从成员面板换到移除确认面板时，那个元素在已关闭的面板里，焦点就丢了，所以这里自己放。
  const origin = useRef<{ kind: "member"; userId: string } | { kind: "invite" } | null>(null);
  const focusAfterClose = useRef<"origin" | "heading" | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const inviteButtonRef = useRef<HTMLButtonElement>(null);

  const resetFeedback = () => {
    setBanner(null);
    setFailed(null);
    setUnclear(null);
    setUnclearKey(null);
  };
  const close = (focus: "origin" | "heading" = "origin") => {
    focusAfterClose.current = focus;
    setSheet({ kind: "closed" });
    resetFeedback();
    setCopied(false);
  };
  const openMember = (userId: string) => {
    origin.current = { kind: "member", userId };
    setSheet({ kind: "member", userId });
  };
  const openInvite = () => {
    origin.current = { kind: "invite" };
    setSheet({ kind: "invite" });
  };
  /** 在同一个面板里换内容（进入确认，或“先不…”回到原来的内容）。 */
  const switchTo = (next: TeamSheet, focusBack: string | null = null) => {
    resetFeedback();
    returnFocus.current = focusBack;
    setSheet(next);
  };

  // 换成确认内容时焦点在“关闭”上（危险动作不是第一个可聚焦元素）；
  // 回到原来内容时焦点回到刚才点的按钮。
  useEffect(() => {
    const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
    if (!dialog) return;
    const target = returnFocus.current
      ? dialog.querySelector<HTMLElement>(`[data-focus-key="${returnFocus.current}"]`)
      : sheet.kind.startsWith("confirm-") && sheet.kind !== "confirm-remove"
        ? dialog.querySelector<HTMLElement>("button")
        : null;
    returnFocus.current = null;
    target?.focus();
  }, [sheet.kind]);

  // 面板关上之后放焦点。在父组件的 effect 里做：它在 Sheet 的 effect（dialog.close() 归还焦点）之后运行。
  useEffect(() => {
    if (sheet.kind !== "closed" || !focusAfterClose.current) return;
    const where = focusAfterClose.current;
    focusAfterClose.current = null;
    const from = origin.current;
    origin.current = null;
    if (from?.kind === "invite") {
      inviteButtonRef.current?.focus();
      return;
    }
    const row =
      where === "origin" && from?.kind === "member"
        ? document.querySelector<HTMLElement>(`[data-member-id="${from.userId}"]`)
        : null;
    (row ?? headingRef.current)?.focus();
  }, [sheet.kind]);

  async function check(op: Operation) {
    setVerifying(true);
    setBusy(op.key);
    try {
      if (await op.verify()) {
        resetFeedback();
        op.onVerified();
      } else {
        setUnclear(null);
        setUnclearKey(null);
        setBanner({ title: op.failText });
        setFailed(op.key);
      }
    } catch (error) {
      const reason = failureReason(error);
      setBanner({
        title: op.unclearTitle,
        // 主按钮是“重新确认”：没有回应、超时的原因句也说“重新确认”（14-10，Designer 2026-12-22）。
        body: RECHECK_TEXT[reason],
      });
      setFailed(null);
      setUnclear(op);
      setUnclearKey(op.key);
    } finally {
      setVerifying(false);
      setBusy(null);
    }
  }

  /**
   * 执行面板主操作：期间面板 busy（其他按钮禁用、不能关闭）。4xx 业务错误（如“团队至少要
   * 保留一位管理员”）显示后端说明；没有回应、超时、5xx 先刷新再决定（通用规则“提交后结果不明确”）。
   */
  async function run(op: Operation) {
    setBusy(op.key);
    resetFeedback();
    let ambiguous = false;
    try {
      await op.submit();
      op.onDone();
    } catch (err) {
      const business = err instanceof ApiError && err.status >= 400 && err.status < 500;
      if (business && op.key === "remove" && err.code === "NOT_FOUND") {
        // 重试移除时对方已经不在：前一次其实成功了（或者别的管理员刚移除了），按成功处理
        // （第 20 条）。和正常移除成功一样重新读取成员列表，这一行立即消失、不能再移除（QA D3）。
        // 列表读取失败不影响“已移除”的结论，但这一行可能还在：告诉用户列表可能不是最新的（D5）。
        await actions
          .refreshMembers()
          .catch((error: unknown) => actions.listStale?.(failureReason(error)));
        op.onVerified();
      } else if (business) {
        // 明确的拒绝：显示原因，按钮不改字（states.md 通用规则“提交失败”、14-06“按钮照旧”）。
        // “再试一次 / 再移除一次”只用于刷新后确认没有成功的情况。
        setBanner({ title: err.message || op.failText });
      } else ambiguous = true;
    } finally {
      setBusy(null);
    }
    if (ambiguous) await check(op);
  }

  const selected =
    sheet.kind === "member" ||
    sheet.kind === "confirm-remove" ||
    sheet.kind === "confirm-demote-self"
      ? members?.items.find((m) => m.user_id === sheet.userId)
      : undefined;

  const createOp = (): Operation => {
    const before = invite?.active ? invite.expires_at : null;
    return {
      key: "create",
      submit: async () => {
        const created = await actions.createInvite();
        setSheet((current) =>
          current.kind === "invite" || current.kind === "confirm-new-link"
            ? { kind: "created", ...created }
            : current,
        );
      },
      // 已经有新链接（有效且有效期和原来的不同）：明文看不到了，按“已有链接”显示。
      verify: async () => {
        const now = await actions.refreshInvite();
        return now.active && now.expires_at !== before;
      },
      onDone: () => undefined,
      onVerified: () => setSheet({ kind: "invite" }),
      failText: "没生成成功，请再试一次。",
      unclearTitle: "没能确认是否生成成功",
    };
  };

  const revokeOp = (): Operation => ({
    key: "revoke",
    submit: actions.revokeInvite,
    verify: async () => !(await actions.refreshInvite()).active,
    onDone: () => close(),
    // 链接已经作废：按“没有链接”显示。
    onVerified: () => {
      actions.notify("邀请链接已作废。");
      close();
    },
    failText: "没作废成功，请再试一次。",
    unclearTitle: "没能确认是否作废成功",
  });

  const roleOp = (member: Member, role: Member["role"]): Operation => ({
    key: "role",
    submit: () => actions.setRole(member, role),
    verify: async () =>
      (await actions.refreshMembers()).items.find((m) => m.user_id === member.user_id)?.role ===
      role,
    onDone: () => close(), // 关闭面板，让成功提示露出来
    onVerified: () => {
      actions.notify(role === "admin" ? "已升为管理员。" : "已降为成员。");
      close();
    },
    failText: "没改成功，请再试一次。",
    unclearTitle: "没能确认角色是否改成功",
  });

  const removeOp = (member: Member): Operation => ({
    key: "remove",
    submit: () => actions.remove(member),
    verify: async () =>
      !(await actions.refreshMembers()).items.some((m) => m.user_id === member.user_id),
    // 移除成功后那一行不在了：焦点回到页面标题。
    onDone: () => close("heading"),
    onVerified: () => {
      actions.notify(`已移除 ${member.display_name}。`);
      close("heading");
    },
    failText: "没移除成功，请再试一次。",
    unclearTitle: "没能确认是否移除成功",
  });

  /** 主按钮：进行中“正在…”，结果不明确时“正在确认…”，刷新也失败时“重新确认”。 */
  const primary = (
    key: Operation["key"],
    labels: { idle: string; busy: string; retry: string },
    op: () => Operation,
    variant: "primary" | "danger-solid" | "secondary" | "danger" = "primary",
    size: "md" | "lg" = "lg",
    extra?: { disabled?: boolean; focusKey?: string },
  ) => (
    <Button
      variant={variant}
      size={size}
      block
      data-focus-key={extra?.focusKey}
      disabled={extra?.disabled}
      loading={busy === key}
      onClick={() => (unclearKey === key && unclear ? void check(unclear) : void run(op()))}
    >
      {busy === key
        ? verifying
          ? "正在确认…"
          : labels.busy
        : unclearKey === key
          ? "重新确认"
          : failed === key
            ? labels.retry
            : labels.idle}
    </Button>
  );

  const bannerNode = banner ? (
    <Banner tone="alert" title={banner.title}>
      {banner.body}
    </Banner>
  ) : null;

  const inviteOpen =
    sheet.kind === "invite" || sheet.kind === "confirm-revoke" || sheet.kind === "confirm-new-link";
  const memberOpen =
    (sheet.kind === "member" || sheet.kind === "confirm-demote-self") && !!selected;

  return (
    // EA-16：放进已登录外壳的页面骨架，返回条回到“我的”（团队成员入口在“我的”下面）。
    // 管理员页面带底部操作栏（tokens.md §7.3：ActionBar 是页面容器的最后一个子元素）。
    <AppPage
      header={<BackBar href="/me" label="我的" />}
      footer={
        members?.can_manage && !loadError ? (
          <ActionBar label="邀请">
            <Button ref={inviteButtonRef} size="lg" block onClick={openInvite}>
              邀请同事加入
            </Button>
          </ActionBar>
        ) : undefined
      }
      className="grid content-start gap-4"
    >
      <h1 ref={headingRef} tabIndex={-1} className="m-0 text-title font-bold focus:outline-none">
        团队成员
      </h1>

      {notice ? (
        <p role="status" className="m-0 rounded-md bg-ink px-4 py-3 text-meta text-white">
          {notice}
        </p>
      ) : null}

      {/* 列表可能不是最新的（D5）：黄色横幅，同一屏只这一条（面板里的横幅在面板里）。 */}
      {stale && members && !loadError ? (
        <Banner
          tone="warn"
          title="成员列表可能不是最新的"
          action={
            <BannerAction
              aria-busy={stale.reloading || undefined}
              aria-disabled={stale.reloading || undefined}
              onClick={() => {
                if (!stale.reloading) onReloadStale?.();
              }}
            >
              {stale.reloading ? "正在读取…" : "重新读取"}
            </BannerAction>
          }
        >
          {stale.reason && !stale.reloading ? FAILURE_TEXT[stale.reason] : undefined}
        </Banner>
      ) : null}

      {loadError ? (
        <Card className="grid gap-3" role="alert">
          <p className="m-0 font-bold">读取不到团队成员。</p>
          <p className="m-0 text-meta text-ink-2">{loadError}</p>
          <Button variant="secondary" onClick={onReload}>
            重新读取
          </Button>
        </Card>
      ) : !members ? (
        <Card className="grid gap-3" aria-busy="true">
          <p className="m-0 text-meta text-muted">正在读取…</p>
          {[0, 1, 2].map((n) => (
            <div key={n} className="h-6 rounded-sm bg-neutral-tint" />
          ))}
        </Card>
      ) : (
        <>
          <Card as="section" padded={false} aria-label="成员列表">
            <ul className="m-0 list-none divide-y divide-line p-0">
              {members.items.map((member) => (
                <li key={member.user_id}>
                  <MemberRow
                    member={member}
                    onOpen={members.can_manage ? () => openMember(member.user_id) : undefined}
                  />
                </li>
              ))}
            </ul>
          </Card>
          {members.can_manage ? null : (
            <p className="m-0 text-meta text-muted">
              只有管理员能邀请或移除成员。需要时，请联系管理员。
            </p>
          )}
        </>
      )}

      {/* 邀请面板：“已有链接”和两种确认（14-11、14-12）是同一个面板换内容。 */}
      <Sheet
        open={inviteOpen}
        onClose={() => close()}
        busy={busy !== null}
        title={
          sheet.kind === "confirm-revoke"
            ? "作废现在的邀请链接？"
            : sheet.kind === "confirm-new-link"
              ? "生成新的邀请链接？"
              : "邀请同事加入"
        }
        description={
          sheet.kind === "confirm-revoke" ? (
            "作废后，这个链接立刻不能用。正在用它加入的同事会失败，需要你重新发一个。"
          ) : sheet.kind === "confirm-new-link" ? (
            <>
              现在的链接有效到{" "}
              <strong className="font-num text-ink">
                {invite?.expires_at ? shortDate(invite.expires_at) : ""}
              </strong>
              。生成新链接后它立刻失效，已经发出去、还没用过的要重新发。
            </>
          ) : invite?.active && invite.expires_at ? (
            <>
              现在有一个有效链接，有效到{" "}
              <strong className="font-num text-ink">{shortDate(invite.expires_at)}</strong>
              。为了安全，链接生成后不能再查看。
            </>
          ) : (
            "生成一个邀请链接，用微信等发给同事。链接 7 天内有效，可以多人使用。"
          )
        }
      >
        {!inviteOpen ? null : sheet.kind === "confirm-revoke" ? (
          <div className="grid gap-2">
            {bannerNode}
            {primary(
              "revoke",
              { idle: "作废链接", busy: "正在作废", retry: "再试一次" },
              revokeOp,
              "danger-solid",
            )}
            <Button variant="ghost" block onClick={() => switchTo({ kind: "invite" }, "revoke")}>
              先不作废
            </Button>
          </div>
        ) : sheet.kind === "confirm-new-link" ? (
          <div className="grid gap-2">
            {bannerNode}
            {primary(
              "create",
              { idle: "生成新链接", busy: "正在生成", retry: "再试一次" },
              createOp,
            )}
            <Button variant="ghost" block onClick={() => switchTo({ kind: "invite" }, "create")}>
              先不生成
            </Button>
          </div>
        ) : (
          <div className="grid gap-2">
            {bannerNode}
            {invite?.active ? (
              <>
                {/* 已有有效链接：两个动作都先确认（14-12、14-11）。 */}
                <Button
                  size="lg"
                  block
                  data-focus-key="create"
                  onClick={() => switchTo({ kind: "confirm-new-link" })}
                >
                  生成新链接
                </Button>
                <Button
                  variant="danger"
                  block
                  data-focus-key="revoke"
                  onClick={() => switchTo({ kind: "confirm-revoke" })}
                >
                  作废现有链接
                </Button>
                <p className="m-0 mt-1 text-meta text-muted">
                  生成新链接后，已经发出去、还没用过的旧链接会立刻失效。
                </p>
              </>
            ) : (
              // 没有有效链接（第一次、已过期、已作废）：不经过确认，直接生成。
              primary(
                "create",
                { idle: "生成邀请链接", busy: "正在生成", retry: "再试一次" },
                createOp,
              )
            )}
          </div>
        )}
      </Sheet>

      <Sheet
        open={sheet.kind === "created"}
        onClose={() => close()}
        busy={busy !== null}
        title="邀请链接已生成"
        description={
          <>
            <strong className="text-ink">请现在复制，之后无法再查看。</strong>
            需要再发时只能重新生成，旧链接会失效。
          </>
        }
      >
        {sheet.kind === "created" ? (
          <div className="grid gap-3">
            <p className="m-0 rounded-md border-[1.5px] border-line-strong bg-paper px-4 py-3 break-all text-ink">
              {sheet.link}
            </p>
            <p className="m-0 text-meta">
              有效到 <strong className="font-num">{shortDate(sheet.expires_at)}</strong>
              ，可多人使用。
            </p>
            <Button
              size="lg"
              block
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(sheet.link);
                  setCopied(true);
                } catch {
                  setBanner({ title: "没复制成功，请长按上面的链接手动复制。" });
                }
              }}
            >
              {copied ? "已复制" : "复制链接"}
            </Button>
            {typeof navigator !== "undefined" && "share" in navigator ? (
              <Button
                variant="secondary"
                block
                onClick={() => void navigator.share({ url: sheet.link }).catch(() => undefined)}
              >
                用微信等发送…
              </Button>
            ) : null}
            {bannerNode}
          </div>
        ) : null}
      </Sheet>

      {/* 成员详情：把自己降为成员的确认（14-13）是同一个面板换内容。 */}
      <Sheet
        open={memberOpen}
        onClose={() => close()}
        busy={busy !== null}
        title={
          sheet.kind === "confirm-demote-self" ? "把自己降为成员？" : (selected?.display_name ?? "")
        }
        description={
          sheet.kind === "confirm-demote-self"
            ? "降级后，你不能再邀请同事、移除成员或修改角色，也不能自己改回来，需要别的管理员帮你升回去。"
            : undefined
        }
      >
        {!memberOpen || !selected ? null : sheet.kind === "confirm-demote-self" ? (
          <div className="grid gap-2">
            {bannerNode}
            {primary(
              "role",
              { idle: "降为成员", busy: "正在修改", retry: "再试一次" },
              () => roleOp(selected, "member"),
              "danger-solid",
            )}
            <Button
              variant="ghost"
              block
              onClick={() => switchTo({ kind: "member", userId: selected.user_id }, "role")}
            >
              先不降级
            </Button>
          </div>
        ) : (
          <div className="grid gap-3">
            <dl className="m-0 grid divide-y divide-line rounded-lg bg-paper">
              <Fact label="角色">{selected.role === "admin" ? "管理员" : "成员"}</Fact>
              <Fact label="录入的客户">
                <span className="font-num">{selected.customer_count}</span> 位
              </Fact>
            </dl>
            {bannerNode}
            {selected.role === "member" ? (
              primary(
                "role",
                { idle: "升为管理员", busy: "正在修改", retry: "再试一次" },
                () => roleOp(selected, "admin"),
                "secondary",
                "md",
                { disabled: !selected.can_promote },
              )
            ) : selected.is_me && selected.can_demote ? (
              // 把自己降为成员：先确认（14-13）。
              <div className="grid gap-1.5">
                <Button
                  variant="secondary"
                  block
                  data-focus-key="role"
                  onClick={() =>
                    switchTo({ kind: "confirm-demote-self", userId: selected.user_id })
                  }
                >
                  降为成员
                </Button>
                <p className="m-0 text-meta text-muted">
                  你可能持有从被移除成员转来的随手记，降级后无法再分配。
                </p>
              </div>
            ) : (
              <div className="grid gap-1.5">
                {primary(
                  "role",
                  { idle: "降为成员", busy: "正在修改", retry: "再试一次" },
                  () => roleOp(selected, "member"),
                  "secondary",
                  "md",
                  { disabled: !selected.can_demote },
                )}
                <p className="m-0 text-meta text-muted">
                  {selected.can_demote
                    ? "对方可能持有从被移除成员转来的随手记，降级后无法再分配。"
                    : "团队至少要有一位管理员。请先把别人升为管理员。"}
                </p>
              </div>
            )}
            {selected.can_remove ? (
              <Button
                variant="danger"
                block
                onClick={() => {
                  resetFeedback();
                  setSheet({ kind: "confirm-remove", userId: selected.user_id });
                }}
              >
                移除出团队
              </Button>
            ) : selected.is_me ? (
              <p className="m-0 text-meta text-muted">不能移除自己。</p>
            ) : null}
          </div>
        )}
      </Sheet>

      <Sheet
        open={sheet.kind === "confirm-remove" && !!selected}
        onClose={() => close()}
        busy={busy !== null}
        title={`移除 ${selected?.display_name ?? ""}？`}
        description={
          <>
            {selected?.display_name}录入的{" "}
            <span className="font-num">{selected?.customer_count ?? 0}</span>{" "}
            位客户会留在团队里，并保留录入人的名字。
          </>
        }
        closeLabel="关闭"
      >
        {selected && sheet.kind === "confirm-remove" ? (
          <div className="grid gap-3">
            {/* 同一屏最多一条横幅：失败时红色横幅替换黄色提醒。 */}
            {bannerNode ?? (
              <Banner tone="warn" title="对方手机上可能还有没同步的内容">
                移除后这些内容不能再传进团队。建议先让对方打开应用同步一次。
              </Banner>
            )}
            {primary(
              "remove",
              { idle: "仍然移除", busy: "正在移除", retry: "再移除一次" },
              () => removeOp(selected),
              "danger-solid",
            )}
            <Button variant="ghost" block onClick={() => close()}>
              先不移除
            </Button>
          </div>
        ) : null}
      </Sheet>
    </AppPage>
  );
}

function MemberRow({ member, onOpen }: { member: Member; onOpen?: () => void }) {
  // data-member-id：面板关上后按它把焦点放回这一行（EA-20 第 15 条）。
  const content = (
    <>
      {/* 名字过长时只省略名字本身；“（我）”和角色放在省略部分之外，总能看全（PO 2026-12-22）。 */}
      <span className="flex min-w-0 flex-1 text-left">
        <span className="min-w-0 truncate text-ink">{member.display_name}</span>
        {member.is_me ? <span className="shrink-0 text-muted">（我）</span> : null}
      </span>
      {member.role === "admin" ? (
        <span className="shrink-0 text-meta text-muted">管理员</span>
      ) : null}
    </>
  );
  const rowClass = "flex min-h-14 w-full items-center gap-3 px-4 py-3 text-body";
  return onOpen ? (
    <button
      type="button"
      data-member-id={member.user_id}
      onClick={onOpen}
      // 行在 Card（overflow-hidden）里：焦点环向内画（负偏移），四边才不会被裁掉。
      className={cx(
        rowClass,
        "cursor-pointer bg-transparent active:bg-neutral-tint",
        "outline-flow focus-visible:outline-3 focus-visible:-outline-offset-3",
      )}
    >
      {content}
      {/* 管理员可以点开的行带“›”（样稿 14-14，PO 2026-12-22）；不可点的行不带。 */}
      <span aria-hidden="true" className="text-title text-muted">
        ›
      </span>
    </button>
  ) : (
    <div className={rowClass}>{content}</div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center justify-between px-4 py-2">
      <dt className="text-ink">{label}</dt>
      <dd className="m-0 text-ink-2">{children}</dd>
    </div>
  );
}

"use client";

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type TextareaHTMLAttributes,
} from "react";
import { withoutRefresh } from "@/lib/failure-text";
import { ApiError } from "@/lib/api-client";
import { omittedText, SOURCE_KIND_LABEL, sourcesLabel } from "@/lib/card-conflicts";
import {
  DATE_CORRECTED_HINT,
  type DraftConflict,
  type FieldName,
  type ReviewOutcome,
  type ReviewStep,
  changedFields,
  charCount,
  DELETED_WITH_SPLIT,
  confirmedPanelBody,
  decideNotMultiple,
  editedByMe,
  editedPanelBody,
  fieldLabel,
  overLimitFields,
  overLimitMessage,
  partitionFields,
  promptDecided,
  recheckReview,
  reviewApi,
  showDateCorrectedHint,
  submitReview,
  supersededBracket,
} from "@/lib/draft-review";
import { setFlashNotice, showFlashNotice, type FlashNotice } from "@/lib/flash-notice";
import { useKeepPage } from "@/lib/local-queue/unsaved-capture";
import type { Draft, Lead, LeadFields } from "@/lib/lead-fields";
import { createSubmission, type QueryFailure } from "@/lib/submission";
import { AppPage, BackBar } from "../shell/app-page";
import { useShell } from "../shell/shell-provider";
import { Banner, BannerAction } from "../ui/banner";
import { Button } from "../ui/button";
import { FieldError } from "../ui/field";
import { cx, focusRing } from "../ui/cx";
import { Sheet } from "../ui/sheet";
import { StatusChip } from "../ui/status-chip";
import { SubmitBar } from "../ui/submit-bar";
import { useDoubleTapGuard } from "../ui/use-double-tap-guard";
import { CardConflicts } from "./card-conflicts";
import { MultiCustomerBlock } from "./multi-customer-block";
import { PromptDecidedSheet, type DecidedSnapshot } from "./prompt-decided";
import { SplitSheet } from "./split-sheet";
import { useBackGuard } from "./use-back-guard";

/**
 * 核对确认页（EA-18 + EA-12，states.md §3、§3.1，样稿 04、10、23）。
 *
 * 只负责“待确认草稿”的那一屏：字段三组、“没提到的”、多位客户提示、冲突面板、未保存离开、
 * 固定操作栏和两步确认。数据规则在 `lib/draft-review.ts`（有单元测试），这里只把状态接到界面上。
 * 记录时间线、补充输入框和整理横幅仍由 `lead-detail.tsx` 渲染后传进来（§4.2 A、B、D 不变）。
 *
 * 父组件用 `key={draft.id}` 挂载：换了一份草稿（新的整理结果）就整体重建。同一份草稿的 revision
 * 变了（存草稿成功、载入别人改过的最新版本）时只把表单值换成新的，不重建——“已存草稿、未确认”的
 * 横幅要留着（EA-18 第 7 条）。表单有没保存的修改时，父组件不会把新草稿传进来（§4.2 C）。
 */
export type DraftReviewProps = {
  lead: Lead;
  /** 表单正在改的那一份（表单有没保存的修改时，父组件不替换它）。 */
  draft: Draft;
  /** 轮询或 409 之后读到的更新的草稿（PR #41：不替换正在改的表单）。 */
  newerDraft: Draft | null;
  timezone?: string;
  title: string;
  backHref: string;
  /** 整理中 / 整理失败横幅（§4.2 B，位置不变）。 */
  banner: ReactNode;
  /** 记录时间线、补充输入框等（§4.2 A、D），放在字段组之后。 */
  records: ReactNode;
  /** “核对整理结果”标题：载入新结果后焦点落在这里（PR #41）。 */
  reviewHeadingRef: RefObject<HTMLHeadingElement | null>;
  onDirtyChange: (dirty: boolean) => void;
  /**
   * 确认（或“重新核对”）开始前报 `true`，结束时报 `false`；成功并且接着就要离开这一页时不报 `false`。
   * 报 `true` 时返回 false：“补充一条”正开着，这次不能开始，成功后的跳转会把它关掉。
   * 由请求自己调用，不跟着这个组件的挂载走：途中轮询可能先把核对页换掉，那次确认回来照样会跳转。
   */
  onConfirming: (confirming: boolean) => boolean;
  /**
   * 用户现在还在这位客户的页面上（`useStillHere`）。请求回来后要自动离开时先问，不在了就不跳转。
   * 由父组件给：核对页只是被轮询换掉时，用户还在这一页，仍然是 true。
   */
  stillHere: () => boolean;
  /** 放弃我的修改，载入新结果（PR #41）。 */
  onLoadNewer: () => void;
  /** 重新读取客户（409、拆分失败后）。 */
  refresh: () => Promise<Lead>;
  /** 收到 409：父组件在用户按面板或那一行上的按钮之前不替换表单（Designer 验收必须改 1）。 */
  onHold: () => void;
  /** 存草稿成功：父组件标记干净，并用保存请求返回的那一份（有的话）更新表单。 */
  onSaved: (saved?: Draft) => void;
  onToast: (text: string) => void;
  /**
   * “这条记录已经被拆分了”面板的“看最新的资料”（EA-12 v2 第 5 条）：父组件放弃这一页的修改、
   * 重新读取客户并换上最新内容，焦点到页面标题。读取失败时抛出（404 = 客户随拆分删除了）。
   */
  onDiscardAndReload: () => Promise<void>;
};

const UNKNOWN_REASON: Record<ReviewStep, Record<QueryFailure, string>> = {
  confirm: {
    no_response: "连接不上，请检查网络后重新核对。",
    timeout: "连接超时，请重新核对。",
    server_error: "服务暂时不可用，请稍后再试。",
    unreadable: "服务暂时不可用，请稍后再试。",
  },
  save: {
    no_response: "连接不上，请检查网络后重新确认。",
    timeout: "连接超时，请重新确认。",
    server_error: "服务暂时不可用，请稍后再试。",
    unreadable: "服务暂时不可用，请稍后再试。",
  },
};

type Pending = { mode: ReviewStep; checking: boolean } | null;
type Problem =
  | { kind: "not_done"; step: ReviewStep }
  | { kind: "unknown"; step: ReviewStep; reason: QueryFailure }
  | { kind: "rejected"; message: string }
  | null;

const LONG_FIELDS = new Set<FieldName>([
  "requirements",
  "delivery_requirement",
  "notes",
  "next_action",
]);

export function DraftReview({
  lead,
  draft,
  newerDraft,
  timezone,
  title,
  backHref,
  banner,
  records,
  reviewHeadingRef,
  onDirtyChange,
  onConfirming,
  stillHere,
  onLoadNewer,
  refresh,
  onHold,
  onSaved,
  onToast,
  onDiscardAndReload,
}: DraftReviewProps) {
  const { refused, goLogin } = useShell();
  const loaded = draft.candidate_data;
  const [fields, setFields] = useState<LeadFields>(loaded);
  const [emptyOpen, setEmptyOpen] = useState(false);
  const [pending, setPending] = useState<Pending>(null);
  const [problem, setProblem] = useState<Problem>(null);
  // PR #41 的两种 409：提示在操作栏里按钮上方（Designer 2026-12-23 改到固定操作栏里）。
  const [stale, setStale] = useState<DraftConflict | null>(null);
  // DRAFT_EDITED / LEAD_CONFIRMED：阻断面板。
  const [panel, setPanel] = useState<DraftConflict | null>(null);
  const [splitUndecided, setSplitUndecided] = useState(false);
  const [deciding, setDeciding] = useState(false);
  // “不是”失败的红字记着是哪条提示的：显示的提示换了（重新读取带来新提示），旧红字不跟过去。
  const [decideError, setDecideError] = useState<{ promptId: string; text: string } | null>(null);
  // “不是，只有 1 位客户”时服务器说别人已经处理过：另开“已经被拆分了”面板。
  const [decidedByOther, setDecidedByOther] = useState<DecidedSnapshot | null>(null);
  // 拆分面板打开期间提示被后台读取拿掉时，面板仍用打开时的那条提示（内容不变）。
  const [shownPrompt, setShownPrompt] = useState(draft.split_prompt ?? null);
  const [splitOpen, setSplitOpen] = useState(false);
  // 拆分面板打开那一刻页面显示的草稿（Designer 复核 1f44ebc）：拆分请求只带这一份。面板开着时后台读取
  // （整理中每 4 秒）可能把表单换成同事刚存的新草稿，带新的 revision 发出去服务器就会接受，同事的修改
  // 悄悄丢掉；带打开时的那一份，服务器拒绝，照常走冲突处理。和“已经被拆分了”面板定住内容是同一条规则。
  const [splitShown, setSplitShown] = useState({ id: draft.id, revision: draft.revision });
  const [leaveOpen, setLeaveOpen] = useState(false);
  // 提交之后的重新读取失败（Designer 验收必须改 3）：单独一句“连接不上……”和“再试一次”，页面内容保留。
  const [readFailed, setReadFailed] = useState(false);
  const [rereading, setRereading] = useState(false);
  // 存草稿查询确认“已处理”、但没读到新的 revision：重新读取成功之前表单只读，不能再提交。
  const [needsReload, setNeedsReload] = useState(false);
  // 服务器返回 SPLIT_UNDECIDED 而页面上还没有提示块：重新读取，块出现后再滚过去、聚焦（必须改 2）。
  const focusMultiWhenShown = useRef(false);
  const submissions = useRef({ save: createSubmission(), confirm: createSubmission() });
  // 目标变了（新的 revision）：下一次存草稿和确认是新的操作，换新编号。
  useEffect(() => {
    submissions.current.save.finish();
    submissions.current.confirm.finish();
  }, [draft.revision]);
  const saved = useRef<Draft | undefined>(undefined);
  const multiTitle = useRef<HTMLHeadingElement>(null);
  // 同一份草稿换了 revision：表单值换成服务器的（React 推荐的“渲染时按 props 调整 state”写法）。
  const [revision, setRevision] = useState(draft.revision);
  if (revision !== draft.revision) {
    setRevision(draft.revision);
    setFields(loaded);
    setStale(null);
  }

  const editable = draft.can_edit !== false;
  const partition = useMemo(() => partitionFields(loaded), [loaded]);
  const changed = changedFields(loaded, fields);
  const dirty = changed.length > 0;
  const overLimit = overLimitFields(fields);
  const edited = editedByMe(fields, draft.ai_candidate_data);
  const busy = pending !== null;
  // 结果不明确、查询也失败时表单只读，直到查清（编号按“一次操作 + 一个目标”持有）。
  const locked = busy || problem?.kind === "unknown" || needsReload;
  // 登录被拒绝（EA-M1A-04）：请求还在路上时先等它自己的结果。之后字段只读但不禁用，改过的内容能选中、
  // 复制；冲突和多位客户的按钮都要用服务器，不再出现。
  const loginRefused = refused && !busy;
  // “不是，只有 1 位客户”成功后，这条提示在页面上就算处理完了（QA EA-QA-24）：表单可能还是旧的一份
  // （例如拆分因同事的修改被拒绝、用户先回去看自己的修改），重新读取不会替换它，提示块却还在、确认仍被
  // 挡住。只把这条提示藏起来，不动表单和修改；冲突那一行照旧。
  const [decidedPromptId, setDecidedPromptId] = useState<string | null>(null);
  const prompt =
    draft.split_prompt && draft.split_prompt.id !== decidedPromptId ? draft.split_prompt : null;
  // 有提示时记下最新的一条；提示没了（后台读取）就保留上一条，开着的拆分面板不被卸载。
  if (prompt && prompt !== shownPrompt) setShownPrompt(prompt);
  // 底部“存草稿”什么时候不能点（确认进行中、结果不明确、要先重新读取）。离开面板里的
  // “存草稿再离开”用同一个条件（QA EA-QA-23）：确认没结束时存草稿会拿着旧版本发出去。
  const saveDisabled =
    (busy && pending?.mode !== "save") || problem?.kind === "unknown" || needsReload;

  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange]);

  // 有没保存的修改时拦下浏览器后退，打开和返回条同一个离开面板（D-01，QA EA-QA-23）。
  // 面板是从哪里打开的决定离开时去哪：返回条 → 返回条的地址；浏览器后退 → 后退本来要去的地方。
  const leaveVia = useRef<"link" | "back">("link");
  const { leaveBack, leaveTo } = useBackGuard(dirty && editable, () => {
    leaveVia.current = "back";
    setLeaveOpen(true);
  });
  useKeepPage(dirty && editable);
  function leavePage() {
    onDirtyChange(false);
    if (refused) return goLogin();
    if (leaveVia.current === "back") leaveBack(backHref);
    else leaveTo(backHref);
  }

  // 没保存就刷新或关闭标签页：浏览器自己的提示（D-01）。应用内返回由返回条拦下来，打开面板。
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  function setField(field: FieldName, value: string) {
    if (refused) return; // 有的手机上只读的日期框仍能打开日历
    setFields((old) => ({ ...old, [field]: value === "" ? null : value }));
    // 内容变了：下一次存草稿和确认是新的操作，换新编号。
    submissions.current.save.finish();
    submissions.current.confirm.finish();
    if (problem?.kind === "not_done" || problem?.kind === "rejected") setProblem(null);
  }

  function focusField(field: FieldName) {
    if (partition.empty.includes(field)) setEmptyOpen(true);
    window.setTimeout(() => {
      const input = document.getElementById(`field-${field}`);
      input?.scrollIntoView({ block: "center" });
      input?.focus();
    });
  }

  function focusMultiBlock() {
    multiTitle.current?.scrollIntoView({ block: "start" });
    multiTitle.current?.focus();
  }

  useEffect(() => {
    if (!focusMultiWhenShown.current || !prompt) return;
    focusMultiWhenShown.current = false;
    focusMultiBlock();
  }, [prompt]);

  /**
   * 请求成功后自动离开，提示留给下一页。用户已经自己离开时不跳转，4 秒的成功提示也不出、不留着：会盖掉
   * 那一页上的“没录到”，或过后才冒出来（Designer 2027-01-02）。只有要用户接着做事的（`sticky`，拆分成功）照样出。
   */
  function leaveAfterRequest(href: string, notice: string | FlashNotice) {
    if (!stillHere()) {
      if (typeof notice !== "string" && notice.sticky) showFlashNotice(notice);
      return;
    }
    setFlashNotice(notice);
    leaveTo(href);
  }

  /** 客户随拆分删除了（“看最新的资料”读到 404）：回到返回条的地址，4 秒提示条。 */
  function leaveDeletedWithSplit() {
    onDirtyChange(false);
    leaveAfterRequest(backHref, DELETED_WITH_SPLIT);
  }

  /** 重新读取客户；失败时显示“连接不上……再试一次”，不抛出、不清掉页面内容。 */
  async function reread() {
    setRereading(true);
    try {
      await refresh();
      setReadFailed(false);
      setNeedsReload(false);
    } catch {
      setReadFailed(true);
    } finally {
      setRereading(false);
    }
  }

  function apply(outcome: ReviewOutcome) {
    // 两步确认的第一步已经存成功、第二步被 SPLIT_UNDECIDED 或其他 4xx 拒绝：先用上存好的那一份
    // （新的 revision，表单算干净），再按拒绝处理。之后的重新读取、存草稿、确认、
    // “存草稿再离开”都拿新的 revision（打开 v2 前必须修好的第 1 条）。
    // 版本冲突（DRAFT_SUPERSEDED、RECORD_DELETED、DRAFT_EDITED、LEAD_CONFIRMED）不用：和 main
    // 一样停在原来那一份上、修改算没保存，冲突提示和离开面板照常（Designer 验收 7a71e41）。
    // 用上存好的那一份会换 revision，换 revision 会清掉刚设的冲突提示，表单也变成“干净”。
    if ((outcome.kind === "split_undecided" || outcome.kind === "rejected") && outcome.saved) {
      saved.current = undefined;
      onSaved(outcome.saved);
    }
    switch (outcome.kind) {
      case "confirmed": {
        onDirtyChange(false);
        leaveAfterRequest("/inbox", {
          text: `${title} 已确认。会出现在导出的 Excel 里。`,
          action: { href: `/leads/${lead.id}`, label: "查看" },
        });
        return;
      }
      case "saved":
        saved.current = undefined;
        onSaved(outcome.draft);
        if (outcome.readFailed) {
          setNeedsReload(true);
          setReadFailed(true);
        } else void reread();
        return;
      case "conflict":
        // 编辑过和没编辑过一样：先让父组件停住表单，再读取最新的（面板要列出改了哪几项）。
        onHold();
        if (
          outcome.conflict.reason === "DRAFT_SUPERSEDED" ||
          outcome.conflict.reason === "RECORD_DELETED"
        )
          setStale(outcome.conflict);
        else setPanel(outcome.conflict);
        void reread();
        return;
      case "split_undecided":
        setSplitUndecided(true);
        if (prompt) focusMultiBlock();
        else {
          focusMultiWhenShown.current = true;
          void reread();
        }
        return;
      case "rejected":
        setProblem({ kind: "rejected", message: withoutRefresh(outcome.error.message) });
        return;
      case "not_done":
        // 第一步存成功、第二步没成功：停在“已存草稿、未确认”，表单用存好的那一份。
        if (outcome.saved) onSaved(outcome.saved);
        if (outcome.readFailed) setReadFailed(true);
        setProblem({ kind: "not_done", step: outcome.step });
        return;
      case "unknown":
        saved.current = outcome.saved;
        setProblem({ kind: "unknown", step: outcome.step, reason: outcome.reason });
        return;
    }
  }

  async function submit(mode: ReviewStep) {
    if (busy || refused) return;
    if (overLimit.length) {
      focusField(overLimit[0].field);
      return;
    }
    if (mode === "confirm" && prompt) {
      setSplitUndecided(true);
      focusMultiBlock();
      return;
    }
    if (mode === "confirm" && !onConfirming(true)) return;
    setProblem(null);
    setStale(null);
    setPending({ mode, checking: false });
    let leaving = false;
    try {
      const outcome = await submitReview({
        mode,
        draft,
        fields,
        dirty,
        api: reviewApi(lead.id),
        submissions: submissions.current,
        // 第一个请求没有明确结果、开始按编号查询：按钮换成“正在确认…”。
        onChecking: (step) => setPending({ mode: step, checking: true }),
      });
      leaving = outcome.kind === "confirmed" && stillHere();
      apply(outcome);
    } finally {
      setPending(null);
      if (mode === "confirm" && !leaving) onConfirming(false);
    }
  }

  async function recheck(step: ReviewStep) {
    if (refused) return;
    if (step === "confirm" && !onConfirming(true)) return;
    setPending({ mode: step, checking: true });
    let leaving = false;
    try {
      const outcome = await recheckReview({
        step,
        draft,
        api: reviewApi(lead.id),
        submissions: submissions.current,
        saved: saved.current,
      });
      leaving = outcome.kind === "confirmed" && stillHere();
      apply(outcome);
    } finally {
      setPending(null);
      if (step === "confirm" && !leaving) onConfirming(false);
    }
  }

  async function notMultiple() {
    if (!prompt) return;
    setDeciding(true);
    setDecideError(null);
    try {
      await decideNotMultiple(prompt.id);
      setDecidedPromptId(prompt.id);
      setSplitUndecided(false);
      onToast("已记下：只有 1 位客户。");
      await reread();
    } catch (error) {
      const other = promptDecided(error);
      if (other) {
        // 内容在打开时定下（条数、有没有没保存的修改）；停住表单，后台读取不替换页面。
        setDecidedByOther({
          decided: other,
          entry: "not_multiple",
          copyCount: prompt.copy_count,
          unsaved: dirty,
        });
        onHold();
        return;
      }
      if (error instanceof ApiError && error.code === "SPLIT_PROMPT_STALE") {
        // 提示已经不挂在当前的待确认草稿上（Designer 复核 e58133a）：不写“请重新加载”，重新读取，
        // 走“有新的整理结果”的处理——没有修改时直接换成最新内容（新提示照常出现），有修改时显示
        // 那一行和“放弃我的修改，载入新结果”，修改不丢。
        await reread();
        return;
      }
      setDecideError({
        promptId: prompt.id,
        text: error instanceof ApiError ? withoutRefresh(error.message) : "没有记下，请再试一次。",
      });
    } finally {
      setDeciding(false);
    }
  }

  // 页头：客户名一行、公司一行（样稿 04-01）；没有联系人时公司或“未命名客户 · 时间”做标题。
  const contact = (fields.contact_name ?? "").trim();
  const company = (fields.company ?? "").trim();
  const nameLine = contact || company || title;
  const bracket = supersededBracket(stale, timezone ?? "UTC");

  const header = (
    <BackBar
      href={backHref}
      label="客户列表"
      trailing={<StatusChip tone="review">待确认</StatusChip>}
      onNavigate={(event) => {
        if (!dirty || !editable) return;
        event.preventDefault();
        leaveVia.current = "link";
        setLeaveOpen(true);
      }}
    />
  );

  const footer = editable ? (
    <SubmitBar
      label="确认操作"
      refused={
        loginRefused
          ? {
              body: "你的修改还在这一页，可以先复制。",
              unknown: problem?.kind === "unknown",
              onLogin: () => (dirty ? setLeaveOpen(true) : goLogin()),
            }
          : null
      }
    >
      {stale ? (
        <div role="alert" className="text-meta text-alert-ink">
          {stale.reason === "RECORD_DELETED" && !newerDraft ? (
            <p className="m-0">这次没有保存。有记录被删除，资料正在重新整理。</p>
          ) : (
            <>
              <p className="m-0">这次没有保存。有新的整理结果{bracket}，你正在改的是旧的一份。</p>
              <Button variant="secondary" className="mt-2" onClick={onLoadNewer}>
                放弃我的修改，载入新结果
              </Button>
            </>
          )}
        </div>
      ) : null}
      {problem ? <ProblemBanner problem={problem} /> : null}
      {readFailed ? (
        <Banner
          tone="alert"
          title="连接不上，请检查网络后再试一次。"
          actionPlacement="below"
          action={
            <BannerAction
              placement="below"
              disabled={rereading}
              aria-busy={rereading || undefined}
              onClick={() => void reread()}
            >
              {rereading ? "正在读取…" : "再试一次"}
            </BannerAction>
          }
        />
      ) : null}
      <div className="grid grid-cols-[8rem_1fr] gap-2">
        <Button
          variant="secondary"
          size="lg"
          disabled={saveDisabled}
          loading={pending?.mode === "save"}
          onClick={() => void submit("save")}
        >
          {pending?.mode === "save" ? (pending.checking ? "正在确认…" : "正在保存…") : "存草稿"}
        </Button>
        {problem?.kind === "unknown" ? (
          <Button
            size="lg"
            loading={busy}
            disabled={busy}
            onClick={() => void recheck(problem.step)}
          >
            {busy ? "正在确认…" : problem.step === "confirm" ? "重新核对" : "重新确认"}
          </Button>
        ) : (
          <Button
            size="lg"
            disabled={(busy && pending?.mode !== "confirm") || needsReload}
            loading={pending?.mode === "confirm"}
            onClick={() => void submit("confirm")}
          >
            {pending?.mode === "confirm" ? "正在确认…" : "确认客户资料"}
          </Button>
        )}
      </div>
    </SubmitBar>
  ) : undefined;

  const groups = partition.groups;
  const included = new Set(draft.included_message_ids ?? []);
  const sources = lead.messages.filter(
    (message) => included.size === 0 || included.has(message.id),
  );
  const dateHint = showDateCorrectedHint(draft, lead.messages, fields);

  return (
    <AppPage header={header} footer={footer}>
      <h1 className="m-0 mt-1 text-name font-bold [overflow-wrap:anywhere]">{nameLine}</h1>
      {contact && company ? (
        <p className="m-0 mt-1 text-body text-muted [overflow-wrap:anywhere]">{company}</p>
      ) : null}
      {banner}
      <h2
        ref={reviewHeadingRef}
        tabIndex={-1}
        className="m-0 mt-5 text-title font-bold focus:outline-none"
      >
        核对整理结果
      </h2>
      <p className="m-0 mt-0.5 text-meta text-muted">以下由 AI 整理，请逐项看一遍。</p>
      {/* 父组件只在表单有修改或 409 之后停住表单时才给 newerDraft（§4.2 C、必须改 1）。 */}
      {newerDraft && !loginRefused ? (
        <div className="mt-4 text-body text-ink">
          <p className="m-0">
            <span className="font-semibold">有新的整理结果{bracket}。</span>
            你正在改的是旧的一份，保存不了。
          </p>
          <Button variant="secondary" className="mt-2" onClick={onLoadNewer}>
            放弃我的修改，载入新结果
          </Button>
        </div>
      ) : null}
      {!editable ? (
        <p className="m-0 mt-4 rounded-lg bg-surface px-4 py-3 text-body text-ink-2">
          这份草稿由 {draft.confirmer_name ?? "录入人"} 整理，只有{" "}
          {draft.confirmer_name ?? "录入人"}{" "}
          或管理员可以确认。发现错误时，点下面的“补充一条”来更正。
        </p>
      ) : null}
      {prompt ? (
        <div inert={loginRefused || undefined}>
          <MultiCustomerBlock
            prompt={prompt}
            titleRef={multiTitle}
            undecided={splitUndecided}
            deciding={deciding}
            error={decideError?.promptId === prompt.id ? decideError.text : ""}
            onSplit={() => {
              setSplitShown({ id: draft.id, revision: draft.revision });
              setSplitOpen(true);
            }}
            onNotMultiple={() => void notMultiple()}
          />
        </div>
      ) : null}
      {sources.length ? (
        <details className="mt-4 rounded-lg bg-surface">
          <summary
            className={cx(
              "flex min-h-14 cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-4 text-body font-semibold",
              focusRing,
            )}
          >
            看原文：{sourcesLabel(sources.map((message) => message.capture_kind))}
            <span aria-hidden="true" className="text-meta">
              ▾
            </span>
          </summary>
          <div className="grid gap-3 px-4 pb-4">
            {sources.map((message) => (
              <div key={message.id} className="grid gap-0.5">
                {message.capture_kind ? (
                  <p className="m-0 text-meta font-semibold text-ink">
                    {SOURCE_KIND_LABEL[message.capture_kind]}
                  </p>
                ) : null}
                <p className="m-0 text-body whitespace-pre-wrap text-ink-2 [overflow-wrap:anywhere]">
                  {message.content}
                </p>
              </div>
            ))}
          </div>
        </details>
      ) : null}
      {draft.source_conflicts?.length ? (
        // 改选就是改字段：和下面的字段一样，提交期间不能改。
        <fieldset disabled={locked || refused} className="m-0 mt-4 min-w-0 border-0 p-0">
          <CardConflicts
            conflicts={draft.source_conflicts}
            values={fields}
            confirmed={lead.confirmed_data}
            onChange={setField}
            readOnly={!editable}
            deciderName={draft.confirmer_name}
          />
        </fieldset>
      ) : null}
      <fieldset disabled={locked && !loginRefused} className="m-0 min-w-0 border-0 p-0">
        <legend className="sr-only">客户资料</legend>
        {groups.map((group) => (
          <section key={group.title} aria-labelledby={`group-${group.title}`}>
            <h3 id={`group-${group.title}`} className="m-0 mx-1 mt-5 mb-2 text-body font-semibold">
              {group.title}
            </h3>
            <div className="overflow-hidden rounded-lg bg-surface">
              {group.fields.map((field) => (
                <FieldRow
                  key={field}
                  field={field}
                  fields={fields}
                  editable={editable}
                  readOnly={refused}
                  edited={edited.has(field)}
                  dateHint={field === "follow_up_date" && dateHint}
                  hint={field === "notes" ? omittedText(draft.omitted_notes ?? []) : null}
                  onChange={setField}
                />
              ))}
            </div>
          </section>
        ))}
        {partition.empty.length ? (
          <section aria-labelledby="group-empty">
            <div className="mx-1 mt-5 mb-2 flex items-baseline justify-between gap-2">
              <h3 id="group-empty" className="m-0 text-body font-semibold">
                没提到的
              </h3>
              <span className="text-meta text-muted">留空不会导出猜测值</span>
            </div>
            <div className="overflow-hidden rounded-lg bg-surface">
              {emptyOpen || !editable ? (
                emptyOpen ? (
                  partition.empty.map((field) => (
                    <FieldRow
                      key={field}
                      field={field}
                      fields={fields}
                      editable={editable}
                      readOnly={refused}
                      edited={edited.has(field)}
                      dateHint={false}
                      onChange={setField}
                    />
                  ))
                ) : (
                  <p className="m-0 px-3.5 py-4 text-body text-muted">
                    {partition.empty.map(fieldLabel).join("、")}
                  </p>
                )
              ) : (
                <div className="flex min-h-15 items-center justify-between gap-3 px-3.5 py-2">
                  <span className="min-w-0 text-body text-muted">
                    {partition.empty.map(fieldLabel).join("、")}
                  </span>
                  <Button
                    variant="ghost"
                    className="-mr-2 shrink-0 text-booth-deep"
                    onClick={() => {
                      setEmptyOpen(true);
                      window.setTimeout(() =>
                        document.getElementById(`field-${partition.empty[0]}`)?.focus(),
                      );
                    }}
                  >
                    填写
                  </Button>
                </div>
              )}
            </div>
          </section>
        ) : null}
      </fieldset>
      {records}
      <ConflictSheet
        conflict={loginRefused ? null : panel}
        changed={newerDraft ? changedFields(loaded, newerDraft.candidate_data) : []}
        timezone={timezone ?? "UTC"}
        onUseLatest={() => {
          setPanel(null);
          onLoadNewer();
        }}
        onBack={() => setPanel(null)}
        onSeeConfirmed={() => {
          // 放弃修改并重新读取：客户已经没有待确认草稿，页面回到已确认资料（父组件的 loadNewer）。
          setPanel(null);
          onLoadNewer();
        }}
      />
      {shownPrompt ? (
        <SplitSheet
          open={splitOpen && !loginRefused}
          prompt={shownPrompt}
          manuallyEdited={draft.revision > 1 || dirty}
          shown={splitShown}
          unsaved={dirty}
          onDecided={onHold}
          onStale={() => {
            setSplitOpen(false);
            void reread();
          }}
          onConflict={(conflict) => {
            // 和确认被版本冲突拒绝一样处理（增补 C.9，不加新文字）。先关拆分面板，下一轮再打开冲突
            // 面板：同时关一个、开一个时，关掉的那个会把焦点还给背后的按钮。
            setSplitOpen(false);
            window.setTimeout(() => apply({ kind: "conflict", conflict }));
          }}
          timezone={timezone ?? "UTC"}
          onReload={onDiscardAndReload}
          onDeleted={leaveDeletedWithSplit}
          onClose={() => setSplitOpen(false)}
          onDone={(copies) => {
            onDirtyChange(false);
            leaveAfterRequest("/inbox", {
              text: `已拆成 ${copies} 条。请逐条删掉不属于这位客户的文字，再开始整理。`,
              sticky: true,
            });
          }}
        />
      ) : null}
      <PromptDecidedSheet
        snapshot={loginRefused ? null : decidedByOther}
        timezone={timezone ?? "UTC"}
        onReload={onDiscardAndReload}
        onDeleted={leaveDeletedWithSplit}
      />
      <LeaveSheet
        open={leaveOpen}
        changed={changed.length}
        overLimit={overLimit.length}
        saving={pending?.mode === "save"}
        saveDisabled={saveDisabled}
        refused={loginRefused}
        onStay={() => setLeaveOpen(false)}
        onTrim={() => {
          setLeaveOpen(false);
          if (overLimit.length) focusField(overLimit[0].field);
        }}
        onLeave={() => {
          setLeaveOpen(false);
          leavePage();
        }}
        onSaveAndLeave={async () => {
          setPending({ mode: "save", checking: false });
          try {
            const outcome = await submitReview({
              mode: "save",
              draft,
              fields,
              dirty,
              api: reviewApi(lead.id),
              submissions: submissions.current,
            });
            setLeaveOpen(false);
            // 存的时候已经自己离开了：不能再退历史或换页面。
            if (outcome.kind === "saved" && stillHere()) leavePage();
            else apply(outcome);
          } finally {
            setPending(null);
          }
        }}
      />
    </AppPage>
  );
}

/** 一个字段一行：字段名（13px/600 muted）+ “· 你改过”，下面是输入框；超限时整行红底、下方说明。 */
function FieldRow({
  field,
  fields,
  editable,
  readOnly,
  edited,
  dateHint,
  hint = null,
  onChange,
}: {
  field: FieldName;
  fields: LeadFields;
  editable: boolean;
  /** 登录被拒绝：还是输入框（能选中、复制），但不能改。 */
  readOnly: boolean;
  edited: boolean;
  dateHint: boolean;
  /** 字段下面的一行小字（名片内容放不下时，25-18）。 */
  hint?: string | null;
  onChange: (field: FieldName, value: string) => void;
}) {
  const value = fields[field] ?? "";
  const excess = charCount(value) - 2000;
  const over = excess > 0;
  const raw = field === "follow_up_date" ? fields.follow_up_date_raw : null;
  const id = `field-${field}`;
  const hintId = `${id}-hint`;
  // 输入框的可访问名称只取字段名（“你改过”另读），测试和读屏按“备注”这样的名字找到它。
  const nameId = `${id}-name`;
  const inputClass = cx(
    "block w-full min-w-0 rounded-sm border-[1.5px] bg-transparent px-0 py-0.5 text-body text-ink",
    over ? "border-alert px-2" : "border-transparent",
    "focus-visible:outline-none disabled:text-ink-2",
  );
  const label = (
    <span className="text-label font-semibold text-muted">
      <span id={nameId}>{fieldLabel(field)}</span>
      {edited ? <span className="text-booth-deep"> · 你改过</span> : null}
    </span>
  );
  const notes = (
    <>
      {raw ? <span className="text-meta text-muted">原话：“{raw}”</span> : null}
      {dateHint ? (
        <span className="text-meta font-semibold text-signal-ink">{DATE_CORRECTED_HINT}</span>
      ) : null}
      {hint ? <span className="text-meta text-muted">{hint}</span> : null}
    </>
  );
  // 超限说明用公共的字段出错写法（红色“!”图标，tokens.md §6，PR #46）；放在 label 外面，
  // 由 aria-describedby 关联，读屏把它读成描述而不是字段名的一部分（同 ui/field.tsx 的 Field）。
  const error = over ? (
    <FieldError id={hintId}>{overLimitMessage(field, excess)}</FieldError>
  ) : null;
  const rowClass = cx(
    "grid min-h-15 gap-0.5 border-b border-line px-3.5 py-2 last:border-b-0",
    over && "bg-alert-tint",
    "focus-within:shadow-[inset_0_0_0_3px_var(--color-flow)]",
  );
  if (!editable)
    return (
      <div className={rowClass}>
        {label}
        <span className="text-body text-ink [overflow-wrap:anywhere]">{value || "—"}</span>
        {notes}
        {error}
      </div>
    );
  return (
    <div className={rowClass}>
      <label className="grid cursor-text gap-0.5">
        {label}
        {field === "follow_up_date" ? (
          <DateInput
            id={id}
            nameId={nameId}
            value={value}
            readOnly={readOnly}
            onChange={(v) => onChange(field, v)}
          />
        ) : (
          <AutoTextarea
            id={id}
            className={inputClass}
            value={value}
            readOnly={readOnly}
            singleLine={!LONG_FIELDS.has(field)}
            aria-labelledby={nameId}
            aria-invalid={over || undefined}
            aria-describedby={over ? hintId : undefined}
            onChange={(event) => onChange(field, event.target.value)}
          />
        )}
        {notes}
      </label>
      {error}
    </div>
  );
}

/**
 * 随内容长高的输入框（Designer 验收必须改 5）：所有文字字段都折行、显示全部内容，高度按实际内容算
 * （包括换行），最多约 8 行，再长就在框里滚动（和字数超限时一样）。
 *
 * 用 textarea 而不是 input：input 只有一行，长的公司名、联系方式会被截在框外。
 * `singleLine`：公司、联系人这类字段按回车不插入换行（内容本来就是一行，只是放不下时折行显示）。
 * 高度在每次内容变化和输入框宽度变化时按 scrollHeight 重算；CSS 的 `field-sizing: content`
 * 更简单，但 Safari 还不支持。
 */
function AutoTextarea({
  singleLine,
  className,
  value,
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { singleLine: boolean; value: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const fit = () => {
      element.style.height = "auto";
      // scrollHeight 不含边框；box-sizing 是 border-box，要把上下边框加回去，否则最后一行被裁掉。
      const border = element.offsetHeight - element.clientHeight;
      element.style.height = `${element.scrollHeight + border}px`;
    };
    fit();
    // 宽度变了（首次排版、窗口或字体变化）才重算；只改高度不会再次触发，不会循环。
    let width = element.clientWidth;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fit();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={1}
      value={value}
      className={cx(className, "max-h-[12.5rem] resize-none overflow-y-auto")}
      onKeyDown={(event) => {
        if (singleLine && event.key === "Enter") event.preventDefault();
      }}
      {...rest}
    />
  );
}

/** 日期输入：空的时候显示占位文字“选一个日期”（原生日期框不支持 placeholder，23-02）。 */
function DateInput({
  id,
  nameId,
  value,
  readOnly,
  onChange,
}: {
  id: string;
  nameId: string;
  value: string;
  readOnly: boolean;
  onChange: (value: string) => void;
}) {
  const [focused, setFocused] = useState(false);
  const empty = !value && !focused;
  return (
    <span className="relative block">
      <input
        id={id}
        type="date"
        readOnly={readOnly}
        aria-labelledby={nameId}
        className={cx(
          "block w-full min-w-0 border-0 bg-transparent p-0 py-0.5 text-body text-ink focus-visible:outline-none",
          empty && "text-transparent",
        )}
        value={value}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(event) => onChange(event.target.value)}
      />
      {empty ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-0 flex items-center text-body text-muted"
        >
          选一个日期
        </span>
      ) : null}
    </span>
  );
}

function ProblemBanner({ problem }: { problem: NonNullable<Problem> }) {
  if (problem.kind === "rejected") return <Banner tone="alert" title={problem.message} />;
  if (problem.kind === "not_done")
    return (
      <Banner
        tone="alert"
        title={problem.step === "confirm" ? "没确认成功，请再试一次。" : "没存成功，请再试一次。"}
      >
        你的修改还在这一页。
      </Banner>
    );
  return (
    <Banner
      tone="alert"
      title={problem.step === "confirm" ? "不确定客户资料有没有确认成功" : "没能确认是否存成功"}
    >
      {UNKNOWN_REASON[problem.step][problem.reason]}你的修改还在这一页。
    </Banner>
  );
}

/** 版本冲突的阻断面板（10-06、23-15、23-16）。DRAFT_SUPERSEDED / RECORD_DELETED 不走这里（§4.2 C）。 */
function ConflictSheet({
  conflict,
  changed,
  timezone,
  onUseLatest,
  onBack,
  onSeeConfirmed,
}: {
  conflict: DraftConflict | null;
  changed: FieldName[];
  timezone: string;
  onUseLatest: () => void;
  onBack: () => void;
  onSeeConfirmed: () => void;
}) {
  const confirmed = conflict?.reason === "LEAD_CONFIRMED";
  return (
    <Sheet
      open={conflict !== null}
      onClose={confirmed ? () => undefined : onBack}
      hideClose={confirmed}
      title={confirmed ? "这位客户已经被确认了" : "这份资料刚被别人改过"}
      description={
        conflict
          ? confirmed
            ? confirmedPanelBody(conflict, timezone)
            : editedPanelBody(conflict, changed, timezone)
          : null
      }
    >
      {confirmed ? (
        <Button size="lg" block onClick={onSeeConfirmed}>
          放弃我的修改，看已确认的资料
        </Button>
      ) : (
        <div className="grid gap-2">
          <Button size="lg" block onClick={onUseLatest}>
            放弃我的修改，用最新的
          </Button>
          <Button variant="ghost" block onClick={onBack}>
            先回去看看我改了什么
          </Button>
        </div>
      )}
    </Sheet>
  );
}

/** 未保存离开（D-01，10-07 / 10-10）。有字段超限时没有“存草稿再离开”。 */
function LeaveSheet({
  open,
  changed,
  overLimit,
  saving,
  saveDisabled,
  refused,
  onStay,
  onTrim,
  onLeave,
  onSaveAndLeave,
}: {
  open: boolean;
  changed: number;
  overLimit: number;
  saving: boolean;
  /** 和底部“存草稿”同一个不可用条件。 */
  saveDisabled: boolean;
  /** 登录被拒绝：草稿存不了，只剩“留在这里”和“不保存，离开”（去登录页）。 */
  refused: boolean;
  onStay: () => void;
  onTrim: () => void;
  onLeave: () => void;
  onSaveAndLeave: () => void;
}) {
  // “不保存，离开”正好在“去登录”原来的位置上。
  const unlessDoubleTap = useDoubleTapGuard(open && refused);
  if (refused)
    return (
      <Sheet
        open={open}
        onClose={onStay}
        title={`改了 ${changed} 处，还没保存`}
        description={`离开后这 ${changed} 处修改会丢掉。`}
      >
        <div className="grid gap-2">
          <Button size="lg" block onClick={(event) => unlessDoubleTap(event, onStay)}>
            留在这里
          </Button>
          <Button variant="danger" block onClick={(event) => unlessDoubleTap(event, onLeave)}>
            不保存，离开
          </Button>
        </div>
      </Sheet>
    );
  return (
    <Sheet
      open={open}
      onClose={onStay}
      busy={saving}
      title={`改了 ${changed} 处，还没保存`}
      description={
        overLimit
          ? `有 ${overLimit} 项超出字数上限，删到上限内才能存草稿。离开后这 ${changed} 处修改会丢掉。`
          : `离开后这 ${changed} 处修改会丢掉。`
      }
    >
      <div className="grid gap-2">
        {overLimit ? (
          <Button size="lg" block onClick={onTrim}>
            回去删减
          </Button>
        ) : (
          <Button size="lg" block loading={saving} disabled={saveDisabled} onClick={onSaveAndLeave}>
            {saving ? "正在保存…" : "存草稿再离开"}
          </Button>
        )}
        <Button variant="danger" block onClick={onLeave}>
          不保存，离开
        </Button>
        {overLimit ? null : (
          <Button variant="ghost" block onClick={onStay}>
            留在这里
          </Button>
        )}
      </div>
    </Sheet>
  );
}

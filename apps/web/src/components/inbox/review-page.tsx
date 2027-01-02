"use client";

/**
 * 核对文字（EA-07；样稿 03-02、09-05 至 09-07、21-01、21-07、21-08、21-10；states.md §2）。
 *
 * 一屏三件事：改文字、选归属、开始整理。按下“文字没问题，开始整理”是**一个请求**
 * （`POST /me/pending/review`，一个 `request_id`、一张回执）：改文字 + 分配 + 登记整理在服务器的
 * 同一个事务里。整理在后台进行，按下后自动跳到下一条，提示“已开始整理”。
 *
 * 结果不明确（没有回应、超时、5xx）时不说“没成功”：按编号查回执（`submitWithReceipt`）——
 * 查到已处理按成功；确认没处理显示“没提交成功，请再试一次”，再提交复用同一个编号；查询也失败显示
 * “没能确认是否提交成功”，主按钮“重新确认”只再查一次、不重新提交。文字一直保留在页面上。
 *
 * 一起记的录音（或打字）和名片是一项（EA-09）：每条一个文字框，一个归属，一起提交。
 * 另一半已经先分给客户时，后到的这一半默认选同一位客户，按钮是“确认归属”，仍要用户点（25-09）。
 *
 * 改过的文字不能悄悄丢掉（states.md §2，Designer 2026-12-25）：
 * - 表单打开以后就一直挂着（一卸载，`useState` 里的文字就没了）。回到前台时重新读取是后台刷新：失败了
 *   什么都不变，下次回到前台再读；读到这条已经不在列表里、而文字改过，留着表单（只读，可以复制）。
 * - 没能确认有没有提交成功时，文字和归属都只读，直到查出结果：不确定的正是刚才那一版，这时再改的
 *   内容可能交不上去。确认没处理后可以再改；改过再提交换新编号，因为服务器把同编号的重发当重放，
 *   旧编号万一后来生效，新文字不会写入却返回成功。
 * - 读取回答 200 但列表读不懂，按读取失败处理：不能当成“列表里没有这一条”。
 * - 同组的几条里改过任何一条都算改过。这时重新读取发现组变了（另一半刚到，或其中一条已经处理），
 *   表单仍是打开时的那几条；没改过才换成新的一组。
 * - 文字改过、只在这一页上时，离开要先问（`useBackGuard`，用法同 `draft-review.tsx`）：浏览器后退、
 *   “稍后”和返回条打开同一个面板；刷新、关标签页由浏览器自己提示。
 *
 * 从“展会笔记”打开时，第三项“只是展会笔记，不是客户”已选中；改选别的再开始整理就完成分配。
 */
import { useRouter } from "next/navigation";
import {
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type Ref,
  type RefObject,
} from "react";
import { withoutRefresh } from "@/lib/failure-text";
import { setFlashNotice } from "@/lib/flash-notice";
import { useKeepPage } from "@/lib/local-queue/unsaved-capture";
import { formatShortTime } from "@/lib/lead-title";
import { kindsLabel } from "@/lib/local-queue/labels";
import {
  groupRecords,
  loadNotes,
  loadPending,
  submitReview,
  type PendingRecord,
  type ReviewTarget,
  type SuggestedCustomer,
} from "@/lib/pending-api";
import { readFailureText } from "@/lib/request-failure";
import { countsChanged } from "@/lib/counts-changed";
import { checkReceipt, createSubmission, submitWithReceipt } from "@/lib/submission";
import { RECHECK_TEXT } from "@/lib/team-api";
import { checkRecordText, overLimitMessage, textLength } from "@/lib/text-limit";
import { OriginalText } from "../leads/original-text";
import { onGuard, useBackGuard } from "../leads/use-back-guard";
import { AppPage, BackBar } from "../shell/app-page";
import { ShellGate } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";
import { useStillHere } from "../shell/use-still-here";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { EmptyState } from "../ui/empty-state";
import { Sheet } from "../ui/sheet";
import { SubmitBar } from "../ui/submit-bar";
import { useDoubleTapGuard } from "../ui/use-double-tap-guard";
import { SelectCustomerSheet, type ChosenCustomer } from "./select-customer-sheet";

type Choice = "new" | "existing" | "note";

type Outcome =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "checking" }
  | { kind: "rejected"; message: string }
  | { kind: "not_done" }
  | { kind: "unknown"; reason: string };

/** 点返回条时先问表单：表单调用 `event.preventDefault()` 就不跳转。 */
type BackBarHandler = (event: MouseEvent<HTMLAnchorElement>) => void;

/**
 * 整页：返回条在表单外面（读取中、读取失败时也要显示），所以用一个 ref 把点击交给里面的表单。
 * .NET 类比：像父窗口持有子控件公开的一个方法；表单没挂上时 ref 是空的，返回条照常跳转。
 */
export function ReviewScreen({ messageId, fromNotes }: { messageId: string; fromNotes: boolean }) {
  const backBar = useRef<BackBarHandler>(null);
  return (
    <AppPage
      header={
        <BackBar
          href={fromNotes ? "/inbox/notes" : "/inbox"}
          label={fromNotes ? "展会笔记" : "待处理"}
          onNavigate={(event) => backBar.current?.(event)}
        />
      }
    >
      {/* 表单放在外壳状态的后面，不放在里面：红条上点“刷新”时外壳回到读取中，放在里面会整个卸载，改过的
          文字就没了（EA-DEVICE-08）。两个都不带会变的 key。 */}
      <ShellGate>{null}</ShellGate>
      <ReviewPage messageId={messageId} fromNotes={fromNotes} backBarRef={backBar} />
    </AppPage>
  );
}

/**
 * 列表读得懂才返回，否则抛出，由调用方按读取失败处理（文案是“返回内容读不懂”那一句）。
 * 在存进状态之前检查：存了读不懂的列表，会被当成“这条已经不在列表里”。
 */
function readableRecords(list: unknown): PendingRecord[] {
  const readable =
    Array.isArray(list) &&
    list.every(
      (item: Partial<PendingRecord> | null) =>
        typeof item?.id === "string" && typeof item.content === "string",
    );
  if (!readable) throw new Error("待处理列表的格式不对");
  return list as PendingRecord[];
}

const idsOf = (records: PendingRecord[]) => records.map((item) => item.id).join();

export function ReviewPage({
  messageId,
  fromNotes,
  backBarRef,
}: {
  messageId: string;
  fromNotes: boolean;
  backBarRef?: Ref<BackBarHandler>;
}) {
  const { status, current, me } = useShell();
  const [records, setRecords] = useState<PendingRecord[] | null>(null);
  const [zone, setZone] = useState<string | undefined>(undefined);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // 打开过的这一条：之后的重新读取失败或读不到它，表单都用它继续挂着。
  const [opened, setOpened] = useState<{
    records: PendingRecord[];
    exhibitionId: string;
    position: string;
  } | null>(null);
  // 表单里有改过的文字，或正在等提交结果：组变了也不能换掉表单。
  const hold = useRef(false);
  // 打开以后一直按这一条自己的展会读：先前点的切换展会这时才完成，新展会的清单里没有它，按那份清单会误说
  // “已经处理过了”，改过的文字也交不上去（EA-DEVICE-08）。
  const shown = opened?.records.some((item) => item.id === messageId) ? opened : null;
  const readId = shown ? shown.exhibitionId : current?.id;

  // `current` 也在依赖里：回到前台时外壳给一个新对象，这里跟着重新读取。刷新后可能选不出当前展会，
  // 已经打开的这一条仍按它自己的展会读，所以只看 `readId`。
  useEffect(() => {
    if (!readId) return;
    let active = true;
    (fromNotes
      ? loadNotes(readId).then((body) => ({ list: body.items, zone: body.exhibition_timezone }))
      : loadPending(readId).then((body) => ({
          list: body.review,
          zone: body.exhibition_timezone,
        }))
    )
      .then(({ list: body, zone: tz }) => {
        if (!active) return;
        const list = readableRecords(body);
        setRecords(list);
        setZone(tz);
        setLoadFailure(null);
        const groups = groupRecords(list);
        const at = groups.findIndex((group) => group.some((item) => item.id === messageId));
        if (at < 0) return;
        const latest = {
          records: groups[at],
          exhibitionId: readId,
          position: `${at + 1} / ${groups.length}`,
        };
        // `hold` 只管正开着的这一项；换到下一项时，上一项留下的值不算。
        setOpened((old) =>
          hold.current &&
          old?.records.some((item) => item.id === messageId) &&
          idsOf(old.records) !== idsOf(latest.records)
            ? old
            : latest,
        );
      })
      .catch((error: unknown) => active && setLoadFailure(readFailureText(error)));
    return () => {
      active = false;
    };
  }, [current, readId, fromNotes, messageId, attempt]);

  if (!shown) {
    // 外壳读取中、读取失败由 `ShellGate` 显示；已经打开的不受影响，表单一直挂着。
    if (status !== "ready") return null;
    if (loadFailure)
      return (
        <div role="alert">
          <EmptyState
            title="读取不到这条记录"
            description={loadFailure}
            action={<Button onClick={() => setAttempt((v) => v + 1)}>重新读取</Button>}
          />
        </div>
      );
    if (!records || !current)
      return (
        <p role="status" className="m-0 py-10 text-center text-meta text-muted">
          正在读取…
        </p>
      );
    return <AlreadyProcessed />;
  }
  const { records: group, exhibitionId, position } = shown;
  const groups = groupRecords(records ?? []);
  const index = groups.findIndex((items) => items.some((item) => item.id === messageId));
  // 展会已经换了：下一条是原来展会的，新打开的页面会按现在的展会去找，找不到。这时提交后回到清单。
  const following =
    fromNotes || exhibitionId !== current?.id ? undefined : (groups[index + 1] ?? groups[0]);
  // 同组的另一半可能刚到：它和这一项还是同一组，不算下一条。
  const next = following?.some((item) => group.some(({ id }) => id === item.id))
    ? undefined
    : following;
  return (
    <ReviewForm
      key={idsOf(group)}
      records={group}
      position={fromNotes ? null : position}
      zone={zone}
      exhibitionId={exhibitionId}
      account={me?.user_id}
      fromNotes={fromNotes}
      // 组里少了任何一条都算：剩下的不能再按原来这一组提交。
      gone={group.some((item) => !(records ?? []).some(({ id }) => id === item.id))}
      holdRef={hold}
      backBarRef={backBarRef}
      doneHref={next ? `/inbox/review/${next[0].id}` : fromNotes ? "/inbox/notes" : "/inbox"}
    />
  );
}

function AlreadyProcessed() {
  const router = useRouter();
  return (
    <EmptyState
      title="这条记录已经处理过了"
      description="它可能已经分配给客户，或者被删除。"
      action={<Button onClick={() => router.replace("/inbox")}>回到待处理</Button>}
    />
  );
}

function ReviewForm({
  records,
  position,
  zone,
  exhibitionId,
  account,
  fromNotes,
  gone,
  holdRef,
  backBarRef,
  doneHref,
}: {
  records: PendingRecord[];
  position: string | null;
  zone?: string;
  exhibitionId: string;
  /** 打开这一页时登录的账号：提交时核对，别的标签页换了账号就不发（D1）。 */
  account?: string;
  fromNotes: boolean;
  /** 最近一次读取成功，但这一组里有一条已经不在列表里。 */
  gone: boolean;
  /** 告诉外面这个表单现在能不能换掉。 */
  holdRef: RefObject<boolean>;
  backBarRef?: Ref<BackBarHandler>;
  /** 提交成功后去哪里：下一条，没有下一条时回列表。 */
  doneHref: string;
}) {
  const router = useRouter();
  const stillHere = useStillHere();
  const { refused, goLogin } = useShell();
  const record = records[0];
  const [texts, setTexts] = useState(() => records.map((item) => item.content));
  const suggested =
    (fromNotes ? null : records.find((item) => item.suggested_customer)?.suggested_customer) ??
    null;
  const [choice, setChoice] = useState<Choice>(fromNotes ? "note" : suggested ? "existing" : "new");
  const [customer, setCustomer] = useState<ChosenCustomer | null>(
    suggested && {
      leadId: suggested.lead_id,
      contactName: suggested.contact_name,
      company: suggested.company,
    },
  );
  const [picking, setPicking] = useState(false);
  const [missingCustomer, setMissingCustomer] = useState(false);
  const [outcome, setOutcome] = useState<Outcome>({ kind: "idle" });
  // 一次用户操作一个编号；新客户的 ID 也是这次操作生成的（重试复用，不会建出两位客户）。
  const submission = useMemo(() => createSubmission(), []);
  const [newLeadId] = useState(() => crypto.randomUUID());
  // 当前编号发出去的是哪一版（文字 + 归属）。
  const sentVersion = useRef<string | null>(null);
  const valid = texts.every((text) => checkRecordText(text).ok);
  const hasCard = records.some((item) => item.capture_kind === "card");
  // 只有一条录音或打字时照旧，不加小标题。
  const titled = hasCard || records.length > 1;
  const busy = outcome.kind === "submitting" || outcome.kind === "checking";
  const unknown = outcome.kind === "unknown";
  // 正在提交、正在确认、没能确认时，列表里没有它多半就是这次提交生效了：等提交自己的结果，不抢先说。
  const processed = gone && !busy && !unknown;
  const edited = texts.some((text, i) => text !== records[i].content);
  // 有改过的文字就不让应用自己换页去带用户回没存成的录音。用 `edited`：已经处理过了的只读文字也只剩这一份。
  useKeepPage(edited);
  useEffect(() => {
    holdRef.current = edited || busy || unknown;
  }, [holdRef, edited, busy, unknown]);
  // 改过的文字只在这一页上。提交中、没能确认、确认中都一样：守卫不跟着结果开关，
  // 不然每次切换都要在历史里放一条、退一条，正好和提交成功后的跳转撞上。
  const guarded = edited && !processed;
  const [leaveOpen, setLeaveOpen] = useState(false);
  // 面板开着时读到这条已经被处理：面板说的已经不对，关掉。
  if (leaveOpen && !guarded) setLeaveOpen(false);
  // 已经决定离开（提交成功，或选了“仍然离开”）：之后刷新不再提示。
  const left = useRef(false);
  // 等提交结果时展会可能换了：离开时用最新的地址，不用点提交那一刻的。
  const latestDoneHref = useRef(doneHref);
  useEffect(() => {
    latestDoneHref.current = doneHref;
  }, [doneHref]);

  function askBeforeLeaving() {
    // 正在提交或确认：留在这一页，也不开面板——这时按钮都不能用，面板给的选择兑现不了。
    if (!busy) setLeaveOpen(true);
  }
  const { leaveTo } = useBackGuard(guarded, askBeforeLeaving);
  useImperativeHandle(backBarRef, () => (event) => {
    if (guarded) {
      event.preventDefault();
      askBeforeLeaving();
    } else if (onGuard()) {
      // 刚改回原值：照常马上离开，但守卫条目还没退掉，要用 `leaveTo` 盖掉它。
      event.preventDefault();
      leaveTo(event.currentTarget.getAttribute("href") ?? "/inbox");
    }
  });

  /**
   * 离开这一页。守卫开着时只能走 `leaveTo`（用新地址盖掉守卫条目），并且之前不能先清掉“改过”的状态：
   * 清掉会让守卫自己延迟后退一次，和这次跳转抢，用户会被带回来。刚变成“已经处理过了”时守卫条目
   * 还在（`onGuard`），同样要走 `leaveTo`。
   */
  function leave(href: string) {
    left.current = true;
    if (guarded || onGuard()) leaveTo(href);
    else router.replace(href);
  }

  useEffect(() => {
    if (!edited) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (left.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [edited]);

  function done() {
    countsChanged("now");
    // 没改文字时后退不拦，等结果的时候用户可能已经走了：不跳转，也不出提示（Designer 2027-01-02）。
    if (!stillHere()) {
      setOutcome({ kind: "idle" });
      return;
    }
    setFlashNotice("已开始整理");
    leave(latestDoneHref.current);
  }

  function target(): ReviewTarget | null {
    if (choice === "note") return { target: "note" };
    if (choice === "new") return { target: "new", lead_id: newLeadId };
    return customer ? { target: "existing", lead_id: customer.leadId } : null;
  }

  async function submit() {
    if (busy || !valid || refused) return;
    const chosen = target();
    if (!chosen) {
      setMissingCustomer(true);
      document.getElementById("choice-existing")?.focus();
      return;
    }
    const version = JSON.stringify([texts, chosen]);
    if (sentVersion.current !== null && sentVersion.current !== version) submission.finish();
    sentVersion.current = version;
    setOutcome({ kind: "submitting" });
    const result = await submitWithReceipt(submission, (id) =>
      submitReview(
        id,
        records.map((item, i) => ({ id: item.id, content: texts[i] })),
        chosen,
        account,
      ),
    );
    if (result.status === "succeeded" || result.status === "confirmed") return done();
    if (result.status === "rejected")
      return setOutcome({ kind: "rejected", message: withoutRefresh(result.error.message) });
    if (result.status === "not_done") return setOutcome({ kind: "not_done" });
    setOutcome({ kind: "unknown", reason: RECHECK_TEXT[failureReasonFromQuery(result.reason)] });
  }

  async function recheck() {
    setOutcome({ kind: "checking" });
    const result = await checkReceipt(submission.id());
    if (result.status === "done") {
      submission.finish();
      return done();
    }
    if (result.status === "not_done") return setOutcome({ kind: "not_done" });
    setOutcome({ kind: "unknown", reason: RECHECK_TEXT[failureReasonFromQuery(result.reason)] });
  }

  if (processed && !edited) return <AlreadyProcessed />;
  // 请求还在路上时等它自己的结果，按钮和横幅照旧；回来以后再换成“登录已过期”。
  const loginRefused = refused && !busy;
  const locked = busy || unknown || processed || refused;
  const primaryLabel =
    outcome.kind === "submitting"
      ? "正在提交…"
      : outcome.kind === "checking"
        ? "正在确认…"
        : unknown
          ? "重新确认"
          : outcome.kind === "not_done"
            ? "再提交一次"
            : suggested
              ? "确认归属"
              : "文字没问题，开始整理";

  return (
    <>
      <div className="grid gap-3">
        <div className="flex items-center justify-between">
          <h1 className="m-0 text-title font-bold">核对文字</h1>
          {position ? <span className="text-meta text-muted">{position}</span> : null}
        </div>
        <p className="m-0 text-meta text-muted">
          {formatShortTime(record.captured_at, zone)} ·{" "}
          {kindsLabel(records.map((item) => item.capture_kind))}
          {record.created_by_name ? ` · 录入人 ${record.created_by_name}` : null}
        </p>
        {loginRefused ? null : processed ? (
          <Banner tone="warn" title="这条记录已经处理过了">
            它可能已经分配给客户，或者被删除。改过的文字还在这一页，可以先复制。
          </Banner>
        ) : outcome.kind === "rejected" ? (
          <Banner tone="alert" title="没有提交">
            {outcome.message}
          </Banner>
        ) : outcome.kind === "not_done" ? (
          <Banner tone="alert" title="没提交成功，请再试一次。">
            改过的文字还在这一页。
          </Banner>
        ) : unknown ? (
          <Banner tone="alert" title="没能确认是否提交成功">
            {outcome.reason}改过的文字还在这一页。
          </Banner>
        ) : null}
        {suggested ? <SuggestionNote record={record} suggested={suggested} zone={zone} /> : null}
        {records.map((item, i) => (
          <RecordText
            key={item.id}
            record={item}
            id={i === 0 ? "review-text" : `review-text-${i}`}
            titled={titled}
            text={texts[i]}
            locked={locked}
            onChange={(value) => setTexts((all) => all.map((old, j) => (j === i ? value : old)))}
          />
        ))}

        <div className="flex items-center justify-between gap-2 text-meta">
          <span className="text-muted">
            识别有误直接改。改好后 AI 才开始整理。
            {hasCard ? "名片照片识别后已删除，这里只有文字。" : null}
          </span>
          {titled ? null : (
            <span className={cx("font-num tabular-nums", valid ? "text-muted" : "text-alert-ink")}>
              {textLength(texts[0])} 字
            </span>
          )}
        </div>

        {/* 锁住时用 inert：不能聚焦和操作，但保持原来的对比度（同展会表单、公司背景页）。 */}
        <fieldset
          className="m-0 grid gap-2 border-0 p-0"
          inert={locked || undefined}
          aria-busy={busy || undefined}
        >
          <legend className="mb-1 text-body font-semibold text-ink">这段记录属于</legend>
          <ChoiceRow checked={choice === "new"} onSelect={() => setChoice("new")} id="choice-new">
            新客户
          </ChoiceRow>
          <ChoiceRow
            id="choice-existing"
            checked={choice === "existing"}
            onSelect={() => {
              setChoice("existing");
              if (!customer) setPicking(true);
            }}
            // 已经选中但还没选人（面板关掉了）：再点这一项要能重新打开面板（Designer PR #49 复核第 4 处）。
            onReselect={customer ? undefined : () => setPicking(true)}
            trailing={
              choice === "existing" && customer ? (
                <button
                  type="button"
                  onClick={() => setPicking(true)}
                  className={cx(
                    "min-h-11 shrink-0 cursor-pointer self-center bg-transparent px-2 text-meta font-semibold text-booth-deep",
                    focusRing,
                  )}
                >
                  换一位
                </button>
              ) : null
            }
          >
            {choice === "existing" && customer ? (
              <span className="grid">
                <span className="line-clamp-2 font-semibold">
                  补充给 {customer.contactName || "这位客户"}
                </span>
                {customer.company ? (
                  <span className="line-clamp-2 text-meta text-muted">{customer.company}</span>
                ) : null}
              </span>
            ) : (
              "补充给已有客户…"
            )}
          </ChoiceRow>
          {missingCustomer && choice === "existing" && !customer ? (
            <p role="alert" className="m-0 text-meta text-alert-ink">
              ! 请先选一位客户。
            </p>
          ) : null}
          <ChoiceRow
            checked={choice === "note"}
            onSelect={() => setChoice("note")}
            id="choice-note"
          >
            只是展会笔记，不是客户
          </ChoiceRow>
        </fieldset>
      </div>
      {/* 页面框（AppPage）的 main 有左右和底部内边距：操作栏贴边贴底。 */}
      <SubmitBar
        label="核对操作"
        className="-mx-4 -mb-6"
        refused={
          loginRefused
            ? {
                body: "改过的文字还在这一页，可以先复制。",
                unknown,
                onLogin: () => (guarded ? askBeforeLeaving() : goLogin()),
              }
            : null
        }
      >
        {/* 360 宽时主按钮一行放下（“文字没问题，开始整理”不折行）：“稍后”收窄。 */}
        {processed ? (
          <Button size="lg" onClick={() => leave("/inbox")}>
            回到待处理
          </Button>
        ) : (
          <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-2">
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => (guarded ? askBeforeLeaving() : leaveTo("/inbox"))}
            >
              稍后
            </Button>
            <Button
              size="lg"
              loading={busy}
              disabled={!valid}
              onClick={() => void (unknown ? recheck() : submit())}
              className="whitespace-nowrap"
            >
              {primaryLabel}
            </Button>
          </div>
        )}
      </SubmitBar>
      <SelectCustomerSheet
        open={picking}
        exhibitionId={exhibitionId}
        onClose={() => setPicking(false)}
        onChoose={(chosen) => {
          setCustomer(chosen);
          setMissingCustomer(false);
          setPicking(false);
        }}
      />
      <LeaveSheet
        open={leaveOpen}
        unknown={unknown}
        onStay={() => setLeaveOpen(false)}
        onLeave={() => {
          if (!refused) return leave("/inbox");
          left.current = true;
          goLogin();
        }}
      />
    </>
  );
}

const TEXT_TITLE: Record<PendingRecord["capture_kind"], string> = {
  voice: "录音转写的文字",
  text: "打字的内容",
  card: "名片上识别出的文字",
};

const THIS_RECORD: Record<PendingRecord["capture_kind"], string> = {
  voice: "这段录音",
  text: "这条打字记录",
  card: "这张名片",
};
const OTHER_RECORD: Record<PendingRecord["capture_kind"], string> = {
  voice: "录音",
  text: "打字记录",
  card: "名片",
};

/** 同组后到（25-09）：说明为什么已经选好了客户。 */
function SuggestionNote({
  record,
  suggested,
  zone,
}: {
  record: PendingRecord;
  suggested: SuggestedCustomer;
  zone?: string;
}) {
  const name = suggested.contact_name || suggested.company || "这位客户";
  // 同一天只写“10:14”；补录或跨过午夜时带上日期，不然会看错是哪天。
  const [day, clock] = formatShortTime(suggested.captured_at, zone).split(" ");
  const sameDay = formatShortTime(record.captured_at, zone).startsWith(`${day} `);
  return (
    <p className="m-0 rounded-md border-l-4 border-flow bg-flow-tint px-3.5 py-3 text-body text-flow-ink [overflow-wrap:anywhere]">
      {THIS_RECORD[record.capture_kind]}和 {sameDay ? clock : `${day} ${clock}`} 的
      {OTHER_RECORD[suggested.capture_kind]}是一起拍的，默认补充给 {name}。
    </p>
  );
}

/** 一条记录的文字框；`titled` 时标题写清来源（25-07、25-08）。 */
function RecordText({
  record,
  id,
  titled,
  text,
  locked,
  onChange,
}: {
  record: PendingRecord;
  id: string;
  titled: boolean;
  text: string;
  locked: boolean;
  onChange: (value: string) => void;
}) {
  const check = checkRecordText(text);
  const over = !check.ok && check.reason === "too_long" ? check.over : 0;
  return (
    <div className="grid gap-1.5">
      <label htmlFor={id} className={titled ? "text-body font-semibold text-ink" : "sr-only"}>
        {titled ? TEXT_TITLE[record.capture_kind] : "记录文字"}
      </label>
      <textarea
        id={id}
        value={text}
        // 只读而不是禁用或 inert：文字还能选中、复制。
        readOnly={locked}
        onChange={(event) => onChange(event.target.value)}
        rows={titled ? 6 : 8}
        className="w-full rounded-md border border-line-strong bg-surface p-3 text-body text-ink"
      />
      {over ? (
        <p role="alert" className="m-0 text-meta text-alert-ink">
          {overLimitMessage(over)}
        </p>
      ) : null}
      {text !== record.content ? (
        <OriginalText original={record.original_content} id={`review-original-${record.id}`} />
      ) : null}
    </div>
  );
}

/**
 * 有改过的文字时离开（画法同核对客户资料页的离开面板，10-07）。
 * 普通面板，不用 `alert`：阻断型面板自带一套后退处理，不能和这一页的守卫同时用。
 *
 * 防连点：“仍然离开”正好在“稍后”原来的位置上，见 `useDoubleTapGuard`；“关闭”、Esc、点遮罩照常。
 */
function LeaveSheet({
  open,
  unknown,
  onStay,
  onLeave,
}: {
  open: boolean;
  /** 没能确认是否提交成功。 */
  unknown: boolean;
  onStay: () => void;
  onLeave: () => void;
}) {
  const unlessDoubleTap = useDoubleTapGuard(open);
  return (
    <Sheet
      open={open}
      onClose={onStay}
      title={unknown ? "没能确认是否提交成功" : "改过的文字还没提交"}
      description={
        unknown
          ? "现在离开的话，如果这次没有提交成功，改过的文字不会保存。"
          : "现在离开，改过的文字不会保存。"
      }
    >
      <div className="grid gap-2">
        <Button size="lg" block onClick={(event) => unlessDoubleTap(event, onStay)}>
          留在这里
        </Button>
        <Button variant="danger" block onClick={(event) => unlessDoubleTap(event, onLeave)}>
          仍然离开
        </Button>
      </div>
    </Sheet>
  );
}

function failureReasonFromQuery(reason: string): keyof typeof RECHECK_TEXT {
  if (reason === "timeout") return "timeout";
  if (reason === "server_error") return "server";
  if (reason === "unreadable") return "unreadable";
  return "network";
}

function ChoiceRow({
  id,
  checked,
  onSelect,
  onReselect,
  children,
  trailing,
}: {
  id: string;
  checked: boolean;
  onSelect: () => void;
  /** 这一项已经选中时再点（或按空格）：单选框不会再发 change，用 click 接住。 */
  onReselect?: () => void;
  children: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  return (
    <div
      className={cx(
        "flex min-h-14 items-stretch gap-2 rounded-md border bg-surface px-3",
        checked ? "border-booth" : "border-line",
      )}
    >
      <label
        htmlFor={id}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 py-2 text-body text-ink"
      >
        <input
          id={id}
          type="radio"
          name="review-choice"
          checked={checked}
          onChange={onSelect}
          onClick={checked ? onReselect : undefined}
          onKeyDown={(event) => {
            // 已选中的单选框按空格，浏览器不一定再发 click（Chromium 不发）。
            if (event.key === " " && checked && onReselect) {
              event.preventDefault();
              onReselect();
            }
          }}
          className="size-5"
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
      </label>
      {trailing}
    </div>
  );
}

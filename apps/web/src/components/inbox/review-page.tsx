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
 * 从“展会笔记”打开时，第三项“只是展会笔记，不是客户”已选中；改选别的再开始整理就完成分配。
 */
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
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
import { checkReceipt, createSubmission, submitWithReceipt } from "@/lib/submission";
import { RECHECK_TEXT } from "@/lib/team-api";
import { checkRecordText, overLimitMessage, textLength } from "@/lib/text-limit";
import { OriginalText } from "../leads/original-text";
import { useShell } from "../shell/shell-provider";
import { ActionBar } from "../ui/action-bar";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { EmptyState } from "../ui/empty-state";
import { SelectCustomerSheet, type ChosenCustomer } from "./select-customer-sheet";

type Choice = "new" | "existing" | "note";

type Outcome =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "checking" }
  | { kind: "rejected"; message: string }
  | { kind: "not_done" }
  | { kind: "unknown"; reason: string };

export function ReviewPage({ messageId, fromNotes }: { messageId: string; fromNotes: boolean }) {
  const router = useRouter();
  const { current, me } = useShell();
  const [records, setRecords] = useState<PendingRecord[] | null>(null);
  const [zone, setZone] = useState<string | undefined>(undefined);
  const [loadFailure, setLoadFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!current) return;
    let active = true;
    (fromNotes
      ? loadNotes(current.id).then((body) => ({ list: body.items, zone: body.exhibition_timezone }))
      : loadPending(current.id).then((body) => ({
          list: body.review,
          zone: body.exhibition_timezone,
        }))
    )
      .then(({ list, zone: tz }) => {
        if (!active) return;
        setRecords(list);
        setZone(tz);
        setLoadFailure(null);
      })
      .catch((error: unknown) => active && setLoadFailure(readFailureText(error)));
    return () => {
      active = false;
    };
  }, [current, fromNotes, attempt]);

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
  const groups = groupRecords(records);
  const index = groups.findIndex((group) => group.some((item) => item.id === messageId));
  if (index < 0)
    return (
      <EmptyState
        title="这条记录已经处理过了"
        description="它可能已经分配给客户，或者被删除。"
        action={<Button onClick={() => router.replace("/inbox")}>回到待处理</Button>}
      />
    );
  const group = groups[index];
  const next = fromNotes ? null : (groups[index + 1] ?? groups[0]);
  return (
    <ReviewForm
      key={group.map((item) => item.id).join()}
      records={group}
      position={fromNotes ? null : `${index + 1} / ${groups.length}`}
      zone={zone}
      exhibitionId={current.id}
      account={me?.user_id}
      fromNotes={fromNotes}
      onDone={() => {
        setFlashNotice("已开始整理");
        if (next && next !== group) router.replace(`/inbox/review/${next[0].id}`);
        else router.replace(fromNotes ? "/inbox/notes" : "/inbox");
      }}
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
  onDone,
}: {
  records: PendingRecord[];
  position: string | null;
  zone?: string;
  exhibitionId: string;
  /** 打开这一页时登录的账号：提交时核对，别的标签页换了账号就不发（D1）。 */
  account?: string;
  fromNotes: boolean;
  onDone: () => void;
}) {
  const router = useRouter();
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
  const valid = texts.every((text) => checkRecordText(text).ok);
  const hasCard = records.some((item) => item.capture_kind === "card");
  // 只有一条录音或打字时照旧，不加小标题。
  const titled = hasCard || records.length > 1;
  const busy = outcome.kind === "submitting" || outcome.kind === "checking";
  const edited = texts.some((text, i) => text !== records[i].content);
  useKeepPage(edited);

  function target(): ReviewTarget | null {
    if (choice === "note") return { target: "note" };
    if (choice === "new") return { target: "new", lead_id: newLeadId };
    return customer ? { target: "existing", lead_id: customer.leadId } : null;
  }

  async function submit() {
    if (busy || !valid) return;
    const chosen = target();
    if (!chosen) {
      setMissingCustomer(true);
      document.getElementById("choice-existing")?.focus();
      return;
    }
    setOutcome({ kind: "submitting" });
    const result = await submitWithReceipt(submission, (id) =>
      submitReview(
        id,
        records.map((item, i) => ({ id: item.id, content: texts[i] })),
        chosen,
        account,
      ),
    );
    if (result.status === "succeeded" || result.status === "confirmed") return onDone();
    if (result.status === "rejected")
      return setOutcome({ kind: "rejected", message: result.error.message });
    if (result.status === "not_done") return setOutcome({ kind: "not_done" });
    setOutcome({ kind: "unknown", reason: RECHECK_TEXT[failureReasonFromQuery(result.reason)] });
  }

  async function recheck() {
    setOutcome({ kind: "checking" });
    const result = await checkReceipt(submission.id());
    if (result.status === "done") {
      submission.finish();
      return onDone();
    }
    if (result.status === "not_done") return setOutcome({ kind: "not_done" });
    setOutcome({ kind: "unknown", reason: RECHECK_TEXT[failureReasonFromQuery(result.reason)] });
  }

  const unknown = outcome.kind === "unknown";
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
        {outcome.kind === "rejected" ? (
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
            busy={busy}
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

        <fieldset className="m-0 grid gap-2 border-0 p-0" disabled={busy}>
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
      <ActionBar label="核对操作" className="-mx-4 -mb-6">
        {/* 360 宽时主按钮一行放下（“文字没问题，开始整理”不折行）：“稍后”收窄。 */}
        <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-2">
          <Button variant="secondary" disabled={busy} onClick={() => router.push("/inbox")}>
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
      </ActionBar>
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
  busy,
  onChange,
}: {
  record: PendingRecord;
  id: string;
  titled: boolean;
  text: string;
  busy: boolean;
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
        readOnly={busy}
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

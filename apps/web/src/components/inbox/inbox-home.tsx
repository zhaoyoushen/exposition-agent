"use client";

/**
 * 待处理（EA-07；样稿 03、09、21-09；states.md §2）。
 *
 * 只按“需要你做什么”分组，没有分段筛选：需要重试 → 核对文字 → 确认资料 → 处理中。
 * 角标 = 需要重试 + 核对文字 + 确认资料（不含处理中），和首页“等你处理”同一个数（服务器同一个函数），
 * 本机的“转写失败”“没认出文字”项也算“需要重试”（Designer 界面 6）。
 *
 * - 名片（EA-09，06-03）没认出文字：“重拍”（旧照片换掉）；识别失败：“重新识别”；都能“改为打字”；
 * - 本机的转写失败项和服务器的项混排在“需要重试”组里，按记录时间从早到晚；还在手机上，到期规则照常；
 * - 服务器的“需要重试”是每位客户一项，“重新整理”是每位客户一个动作（states.md §4.2）；
 * - 转交来的项（成员被移除时转给我）小字行加“李强 录入”，不写“已移除”（PO D4、Designer）；
 * - 最下面“展会笔记（N）›”，N 为 0 不显示，不算角标（D3b）；
 * - 读取失败：出错块 + 本机内容照常列出（“你刚记的内容都在手机上，不会丢”）。
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { Exhibition } from "@/lib/exhibition-context";
import { apiRequest } from "@/lib/api-client";
import { formatShortTime } from "@/lib/lead-title";
import {
  itemMeta,
  KIND_LABEL,
  kindsLabel,
  listChip,
  transcribeFailedText,
} from "@/lib/local-queue/labels";
import type { LocalItem } from "@/lib/local-queue/types";
import { groupRecords, loadPending, type Pending, type PendingCustomer } from "@/lib/pending-api";
import { readFailureText } from "@/lib/request-failure";
import { createSubmission } from "@/lib/submission";
import { useDeviceQueue } from "../device/device-queue";
import { useMinuteClock } from "../device/sync-panel";
import { CardCapture } from "../record/card-capture";
import { CaptureFlow } from "../record/capture-flow";
import { WithCurrentExhibition } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { EmptyState } from "../ui/empty-state";
import { StatusChip, type StatusTone } from "../ui/status-chip";

const TONE: Record<string, StatusTone> = {
  local: "local",
  processing: "processing",
  due: "due",
  fail: "failed",
};

const FAILURE_LINE: Record<string, string> = {
  temporary: "原文已保存，可以重试",
  not_configured: "AI 服务暂时用不了，请稍后再重新整理",
  data_invalid: "资料里有不合规的内容，请先检查待确认的资料",
};

const VOICE_KEPT = " · 录音还在这台手机上，不用重录";

/** 名片识别失败时小字后面接的话（06-03，Designer 2026-12-25）。 */
const CARD_FAILURE = {
  no_speech: " · 照片可能太暗或反光",
  not_configured: " · 名片识别暂时用不了，请稍后再试。",
  failed: " · 照片还在这台手机上，不用重拍",
};

/**
 * 打字屏和名片面板的状态、界面都放在这里，在 `WithCurrentExhibition` 外面（EA-DEVICE-08）：清单按展会用 key
 * 整块重建，外壳读取中、读不到时也会卸载；放在里面，先前点的切换展会这时才完成，打的字就没了。
 * 存下的内容跟着原来那一条的展会、目标和组，和现在是哪个展会无关。
 */
export function InboxHome() {
  const { me } = useShell();
  // 展会名称在打开时记下：换了展会以后不能写成新的那个。
  const [typing, setTyping] = useState<{ item: LocalItem; exhibitionName: string } | null>(null);
  const [retaking, setRetaking] = useState<LocalItem | null>(null);
  return (
    <>
      <h1 className="m-0 mb-3 text-title font-bold">待处理</h1>
      <WithCurrentExhibition>
        {(exhibition) => (
          <Inbox
            key={exhibition.id}
            exhibition={exhibition}
            onType={(item) => setTyping({ item, exhibitionName: exhibition.name })}
            onRetake={setRetaking}
          />
        )}
      </WithCurrentExhibition>
      {/* 一直挂着，只用 open 控制：没存进手机、后来才存成的照片也由它认领。 */}
      <CardCapture
        open={retaking !== null}
        dataFlow={me?.data_flow ?? null}
        target={retaking?.target ?? { kind: "inbox" }}
        replace={retaking}
        typingReplaces
        onClose={() => setRetaking(null)}
        onSaved={() => setRetaking(null)}
      />
      {typing ? (
        <ReplaceWithText
          item={typing.item}
          userId={me?.user_id ?? ""}
          exhibitionName={typing.exhibitionName}
          onClose={() => setTyping(null)}
        />
      ) : null}
    </>
  );
}

function customerTitle(item: { contact_name: string | null; company: string | null }): string {
  return (
    [item.contact_name, item.company].filter((value) => value?.trim()).join(" · ") || "未命名客户"
  );
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="grid grid-cols-[minmax(0,1fr)] gap-2">
      <h2 className="m-0 text-body font-bold text-ink">
        {title}
        {hint ? <span className="ml-1 text-meta font-normal text-muted">{hint}</span> : null}
      </h2>
      <ul className="m-0 list-none divide-y divide-line rounded-md border border-line bg-surface p-0">
        {children}
      </ul>
    </section>
  );
}

const rowLink = cx(
  "flex min-h-14 items-start justify-between gap-2 px-3 py-2.5 text-ink no-underline",
  focusRing,
);

function Inbox({
  exhibition,
  onType,
  onRetake,
}: {
  exhibition: Exhibition;
  /** 点了“改为打字”。 */
  onType: (item: LocalItem) => void;
  /** 点了“重拍”。 */
  onRetake: (item: LocalItem) => void;
}) {
  const queue = useDeviceQueue();
  const now = useMinuteClock();
  const [pending, setPending] = useState<Pending | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    loadPending(exhibition.id)
      .then((body) => {
        if (!active) return;
        setPending(body);
        setFailure(null);
      })
      .catch((error: unknown) => active && setFailure(readFailureText(error)));
    return () => {
      active = false;
    };
  }, [exhibition.id, attempt]);

  const reload = useCallback(() => setAttempt((value) => value + 1), []);
  const localFailed = queue.items
    .filter((item) => item.exhibitionId === exhibition.id && item.state === "transcribe_failed")
    .sort((a, b) => a.firstSavedAt.localeCompare(b.firstSavedAt));
  const zone = pending?.exhibition_timezone ?? exhibition.timezone;

  async function retryCustomer(item: PendingCustomer) {
    setRetrying(item.lead_id);
    const submission = createSubmission();
    try {
      await apiRequest(`/leads/${item.lead_id}/process`, {
        method: "POST",
        body: JSON.stringify({ attempt_id: submission.id() }),
      });
    } catch {
      // 没有明确结果：重新读取待处理，状态以服务器为准（states.md §4.2 C）。
    } finally {
      setRetrying(null);
      reload();
    }
  }

  // 正在识别的名片列在“处理中”（25-06）；它还在手机上，不算角标。
  const recognizing = queue.items.filter(
    (item) =>
      item.exhibitionId === exhibition.id &&
      item.captureKind === "card" &&
      item.text === null &&
      item.id === queue.inFlight,
  );
  const reviews = groupRecords(pending?.review ?? []);
  const retryCount = (pending?.retry.length ?? 0) + localFailed.length;
  const nothing =
    pending &&
    retryCount === 0 &&
    !pending.review.length &&
    !pending.confirm.length &&
    !pending.processing.length &&
    !recognizing.length;

  return (
    // 单列网格用 minmax(0, 1fr)：长客户名、长录入人名不能把整页撑宽（Designer PR #49 复核第 3 处）。
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      {failure ? (
        <div role="alert">
          <EmptyState
            title="读取不到待处理"
            description={`${failure}你刚记的内容都在手机上，不会丢。`}
            action={
              <Button
                onClick={() => {
                  // 点了先换成“正在读取待处理…”，和客户列表、客户页一样（Designer network-message.md 第 3 条）；
                  // 已经读出过内容时不闪空，提示留到读到为止。
                  if (!pending) setFailure(null);
                  reload();
                }}
              >
                重新读取
              </Button>
            }
          />
        </div>
      ) : !pending ? (
        <p role="status" className="m-0 py-6 text-center text-meta text-muted">
          正在读取待处理…
        </p>
      ) : null}

      {retryCount ? (
        <Section title="需要重试" hint={String(retryCount)}>
          {localFailed.map((item) => {
            const chip = listChip(item, { now, online: queue.online, inFlight: queue.inFlight });
            const failedText = transcribeFailedText(item);
            const card = item.captureKind === "card";
            return (
              <li key={item.id} className="grid grid-cols-[minmax(0,1fr)] gap-2 px-3 py-2.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="m-0 font-semibold">未命名客户 · {KIND_LABEL[item.captureKind]}</p>
                    <p className="m-0 text-meta text-muted">
                      {itemMeta(item, now)}
                      {card ? CARD_FAILURE[item.transcribeFailure ?? "failed"] : VOICE_KEPT}
                      {chip.text !== failedText ? ` · ${failedText}` : ""}
                    </p>
                  </div>
                  <StatusChip tone={TONE[chip.tone]} spinner={chip.spinner}>
                    {chip.text}
                  </StatusChip>
                </div>
                <div className="flex gap-2">
                  {card && item.transcribeFailure === "no_speech" ? (
                    <Button onClick={() => onRetake(item)}>重拍</Button>
                  ) : card ? (
                    <Button onClick={() => void queue.retryTranscription(item.id)}>重新识别</Button>
                  ) : (
                    <Button
                      variant="secondary"
                      onClick={() => void queue.retryTranscription(item.id)}
                    >
                      重新转写
                    </Button>
                  )}
                  <Button variant="ghost" onClick={() => onType(item)}>
                    改为打字
                  </Button>
                </div>
              </li>
            );
          })}
          {pending?.retry.map((item) => (
            <li key={item.lead_id} className="grid grid-cols-[minmax(0,1fr)] gap-2 px-3 py-2.5">
              <div className="flex items-start justify-between gap-2">
                <Link
                  href={`/leads/${item.lead_id}`}
                  className="min-w-0 flex-1 text-ink no-underline"
                >
                  <p className="m-0 line-clamp-2 [overflow-wrap:anywhere] font-semibold">
                    {customerTitle(item)}
                  </p>
                  <p className="m-0 text-meta text-muted">
                    {FAILURE_LINE[item.failure_kind ?? "temporary"]} · {item.count} 条
                  </p>
                </Link>
                <StatusChip tone="failed">整理失败</StatusChip>
              </div>
              <div>
                <Button
                  variant="secondary"
                  loading={retrying === item.lead_id}
                  onClick={() => void retryCustomer(item)}
                >
                  {retrying === item.lead_id ? "正在提交…" : "重新整理"}
                </Button>
              </div>
            </li>
          ))}
        </Section>
      ) : null}

      {reviews.length ? (
        <Section title="核对文字" hint={`${reviews.length} · 转写好了，看一眼再整理`}>
          {reviews.map(([record, ...others]) => (
            <li key={record.id}>
              <Link href={`/inbox/review/${record.id}`} className={rowLink}>
                <div className="min-w-0 flex-1">
                  <p className="m-0 font-semibold">未命名客户</p>
                  <p className="m-0 line-clamp-2 text-meta text-ink-2 [overflow-wrap:anywhere]">
                    {record.content}
                  </p>
                  <p className="m-0 flex min-w-0 text-meta text-muted">
                    <span className="shrink-0">
                      {formatShortTime(record.captured_at, zone)} ·{" "}
                      {kindsLabel([record, ...others].map((item) => item.capture_kind))}
                    </span>
                    {!record.is_mine && record.created_by_name ? (
                      <span className="min-w-0 truncate">
                        &nbsp;· {record.created_by_name} 录入
                      </span>
                    ) : null}
                  </p>
                </div>
                <StatusChip tone="review">待核对</StatusChip>
              </Link>
            </li>
          ))}
        </Section>
      ) : null}

      {pending?.confirm.length ? (
        <Section title="确认资料" hint={`${pending.confirm.length} · AI 已整理，等你确认`}>
          {pending.confirm.map((draft) => (
            <li key={draft.draft_id}>
              <Link href={`/leads/${draft.lead_id}`} className={rowLink}>
                <div className="min-w-0 flex-1">
                  <p className="m-0 line-clamp-2 [overflow-wrap:anywhere] font-semibold">
                    {customerTitle(draft)}
                  </p>
                  <p className="m-0 text-meta text-muted">
                    {formatShortTime(draft.created_at, zone)}
                  </p>
                </div>
                <StatusChip tone="review">待确认</StatusChip>
              </Link>
            </li>
          ))}
        </Section>
      ) : null}

      {pending?.processing.length || recognizing.length ? (
        <Section title="处理中" hint="不用管，好了会出现在上面">
          {recognizing.map((item) => (
            <li key={item.id} className="flex items-start justify-between gap-2 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="m-0 font-semibold">未命名客户 · {KIND_LABEL.card}</p>
                <p className="m-0 text-meta text-muted">{itemMeta(item, now)}</p>
              </div>
              <StatusChip tone="processing">识别中</StatusChip>
            </li>
          ))}
          {pending?.processing.map((item) => (
            <li key={item.lead_id}>
              <Link href={`/leads/${item.lead_id}`} className={rowLink}>
                <p className="m-0 min-w-0 flex-1 line-clamp-2 [overflow-wrap:anywhere] font-semibold">
                  {customerTitle(item)}
                </p>
                <StatusChip tone="processing">整理中</StatusChip>
              </Link>
            </li>
          ))}
        </Section>
      ) : null}

      {nothing ? (
        <EmptyState
          title="都处理完了"
          description="新记的客户转写好后会出现在这里。"
          action={
            <Link href="/record" className="font-semibold text-booth-deep">
              去记录
            </Link>
          }
        />
      ) : null}

      {pending?.notes_count ? (
        <Link
          href="/inbox/notes"
          className={cx(
            "flex min-h-14 items-center justify-between rounded-md border border-line bg-surface px-3 text-ink no-underline",
            focusRing,
          )}
        >
          <span className="font-semibold">展会笔记（{pending.notes_count}）</span>
          <span aria-hidden="true">›</span>
        </Link>
      ) : null}
    </div>
  );
}

/** “改为打字”：打的字代替这段录音，存成新的一条（期限从存下时重新算），录音同一事务删掉。 */
function ReplaceWithText({
  item,
  userId,
  exhibitionName,
  onClose,
}: {
  item: LocalItem;
  userId: string;
  exhibitionName: string;
  onClose: () => void;
}) {
  const queue = useDeviceQueue();
  return (
    <CaptureFlow
      mode="text"
      target={item.target}
      exhibitionName={exhibitionName}
      userId={userId}
      dataFlow={null}
      online={queue.online}
      onDone={() => onClose()}
      replaces={item}
    />
  );
}

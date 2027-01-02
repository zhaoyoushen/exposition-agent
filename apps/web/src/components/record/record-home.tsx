"use client";

/**
 * 记录首页（EA-17；样稿 01、02-02、08、17、20-04、20-05；states.md §1、§1.1）。
 *
 * - 一条横幅（按优先级，同一屏只一条）；
 * - 三个数字：今天已记、等你处理、已确认（`GET /exhibitions/{id}/summary`，本人、当前展会，PO D9）。
 *   “等你处理”加上本机的转写失败（它属于“需要重试”，Designer 界面 6）。由外壳读取，和角标同一份
 *   （`useHomeNumbers`；什么时候重新读取见 `use-exhibition-counts.ts`）；
 * - “说一位客户”大按钮（全屏录音）、“打字记录”、“拍名片”。服务器没有配置名片识别时不显示“拍名片”，
 *   “打字记录”占满一行（PO Q5，EA-09）；
 * - 拍完名片换成 06-02（`CardSavedPage`）：只有从那里的两个按钮说的或打的，才和名片算同一位客户；
 * - 提示卡“填写发件人资料”“邀请同事一起记”（EA-21，`HomeTips`）：在两个入口下面，展会举办期间不显示；
 * - “刚刚记的”：这台手机上还没上传的内容（当前展会），每条带状态标签；
 * - 存下后提示“已存到手机”；录音被打断时提示“录音被打断，已存下 42 秒。”（不自动消失，“知道了”）。
 *   两条都在 `RecordHome` 里，没有当前展会时也显示（`useHomeNotices`）。
 *
 * 没有当前展会时不能录（EA-17 验收 4）：交给 `WithCurrentExhibition` 显示 08-01 / 08-07。
 */
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Exhibition } from "@/lib/exhibition-context";
import { countsChanged } from "@/lib/counts-changed";
import { clearFlashNotice } from "@/lib/flash-notice";
import { itemMeta, itemTitle, listChip } from "@/lib/local-queue/labels";
import { getMeta, setMeta } from "@/lib/local-queue/store";
import { useAnyCustomerOpen, useCustomerOpen } from "@/lib/local-queue/unsaved-capture";
import { durationLabel, phoneDay } from "@/lib/local-queue/time";
import { useDeviceQueue } from "../device/device-queue";
import { useMinuteClock } from "../device/sync-panel";
import { useHomeNumbers } from "../shell/use-home-numbers";
import { MicIcon } from "../shell/nav-icons";
import { WithCurrentExhibition } from "../shell/shell-gate";
import { useShell } from "../shell/shell-provider";
import { Banner, BannerAction } from "../ui/banner";
import { cx, focusRing } from "../ui/cx";
import { Button } from "../ui/button";
import { FloatingToast, TOAST_MS } from "../ui/floating-toast";
import { KeepTogether } from "../ui/keep-together";
import { StatusChip, type StatusTone } from "../ui/status-chip";
import { CardCapture, CardSavedPage, type SavedCard } from "./card-capture";
import {
  CaptureFlow,
  NOT_RECORDED_NOTICE,
  NOT_RECORDED_TEXT,
  SAVED_TEXT,
  type CaptureDone,
  type CaptureMode,
} from "./capture-flow";
import { catchUpCount, chooseHomeBanner, HomeBannerView, storageLow } from "./home-banner";
import { HomeTips } from "./home-tips";
import type { MicError } from "./use-recorder";

const TONE: Record<string, StatusTone> = {
  local: "local",
  processing: "processing",
  due: "due",
  fail: "failed",
};

function reminderKey(userId: string): string {
  return `reminder_day:${userId}`;
}

const MIC_TEXT: Record<MicError, string> = {
  denied:
    "浏览器不让用麦克风。可以先打字。要录音，请在浏览器的网站设置里允许使用麦克风，再点“再试一次”。",
  missing: "没有找到麦克风。请连接设备后再试一次，也可以先打字。",
  busy: "麦克风暂时用不了，请关闭占用麦克风的应用后再试一次，也可以先打字。",
  other: "没能开始录音。请再试一次，也可以先打字。",
};

/**
 * 底部的两条提示。存下之后外壳可能马上把首页换成“先选一个展会”（登录恢复后请用户选），`Home` 会卸载，
 * 所以状态和计时放在 `RecordHome`；离开记录首页时一起消失。
 */
function useHomeNotices() {
  const { recovered, clearRecovered } = useDeviceQueue();
  // 存下的次数，0 是不显示。从存下那一刻数 4 秒，和提示这时看不看得见无关；又存一条就重新数。
  const [saved, setSaved] = useState(0);
  const [interrupted, setInterrupted] = useState<string | null>(null);
  // 没录到、没能开始录：和“录音被打断”同一个位置，不会同时有（开始录音时两个都去掉）。
  const [notRecorded, setNotRecorded] = useState<string | null>(null);
  useEffect(() => {
    if (!saved) return;
    const timer = window.setTimeout(() => setSaved(0), TOAST_MS);
    return () => window.clearTimeout(timer);
  }, [saved]);

  // 用户又存下了一条（录音、打字、名片）：“没有存下”换成这一次的提示，离开录音屏以后才出的那一条也清掉
  // （Designer 2027-01-02）。没存成、后台上传成功都不算，不调用这里。
  const clearNotRecorded = useCallback(() => {
    setNotRecorded(null);
    clearFlashNotice(NOT_RECORDED_NOTICE);
  }, []);
  const onSaved = useCallback(
    (cut: string | null) => {
      clearNotRecorded();
      if (cut) setInterrupted(cut);
      else setSaved((count) => count + 1);
    },
    [clearNotRecorded],
  );
  const dismissInterrupted = () => {
    setInterrupted(null);
    setNotRecorded(null);
    clearRecovered();
  };
  // 上次没来得及转正的录音（页面加载时发现）：同一个提示条，“上次的录音被打断”。
  const shownInterrupted =
    interrupted ??
    (recovered !== null ? `上次的录音被打断，已存下 ${durationLabel(recovered)}。` : null);
  return {
    saved: saved > 0,
    interrupted: shownInterrupted,
    notRecorded,
    onSaved,
    onNotRecorded: setNotRecorded,
    clearNotRecorded,
    dismissInterrupted,
  };
}

export function RecordHome() {
  const notices = useHomeNotices();
  // “名片已存到手机”那一屏不显示“已存到手机”和“录音被打断”；“没录到”要显示，不然用户以为存下了。
  const cardOpen = useAnyCustomerOpen();
  const stays = notices.notRecorded ?? (cardOpen ? null : notices.interrupted);
  return (
    <>
      <h1 className="sr-only">记录</h1>
      <WithCurrentExhibition notice={<NoExhibitionNotice />}>
        {(exhibition) => (
          <Home
            exhibition={exhibition}
            onSaved={notices.onSaved}
            onNotRecorded={notices.onNotRecorded}
            clearNotRecorded={notices.clearNotRecorded}
            dismissInterrupted={notices.dismissInterrupted}
          />
        )}
      </WithCurrentExhibition>
      {stays ? (
        <FloatingToast
          text={stays}
          stays
          action={{ label: "知道了", onClick: notices.dismissInterrupted }}
        />
      ) : cardOpen ? null : (
        <FloatingToast text={notices.saved ? SAVED_TEXT : null} />
      )}
    </>
  );
}

/**
 * 没有当前展会的首页（PO、Designer 2026-12-23）：被移除的人打开应用时得到一个空的个人团队，
 * 首页是“还没有当前展会”的空状态——手机上无法上传的内容也要在这里看得见。和正常首页同一条横幅、
 * 同样的位置（顶部条下面、正文第一条），下面是 states.md 05-03 的“放弃这 N 条”（打开同步面板的
 * 二次确认）；同步面板（点胶囊）列出每一条、每条都能放弃，不依赖当前展会。没有无法上传的内容时什么都不显示。
 */
function NoExhibitionNotice() {
  const queue = useDeviceQueue();
  const now = useMinuteClock();
  const blocked = queue.items.filter((item) => item.blocked);
  if (!blocked.length) return null;
  return (
    <div className="mb-3 grid grid-cols-[minmax(0,1fr)] gap-2">
      <HomeBannerView
        banner={{ kind: "blocked", items: blocked }}
        now={now}
        online={queue.online}
        onSync={() => queue.openPanel()}
      />
      <Button variant="danger" block onClick={() => queue.openPanel({ discardBlocked: true })}>
        放弃这 {blocked.length} 条
      </Button>
    </div>
  );
}

/** “打字记录”“拍名片”：大按钮下面的次要入口，64px 高。 */
function SecondaryEntry({
  label,
  hint,
  onClick,
}: {
  label: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cx(
        "grid min-h-16 w-full cursor-pointer place-items-center rounded-md border-[1.5px] border-booth bg-surface text-booth-deep",
        focusRing,
      )}
    >
      <span className="text-body font-bold">{label}</span>
      <span className="text-meta text-muted">{hint}</span>
    </button>
  );
}

function Home({
  exhibition,
  onSaved,
  onNotRecorded,
  clearNotRecorded,
  dismissInterrupted,
}: {
  exhibition: Exhibition;
  /** 存下了。录音被打断时给那一句，平时给 null。 */
  onSaved: (interrupted: string | null) => void;
  /** 没录到或没能开始录，给要显示的那一句。 */
  onNotRecorded: (text: string) => void;
  /** 存下了名片：“名片已存到手机”那一屏自己会说，这里只去掉“没录到”。 */
  clearNotRecorded: () => void;
  dismissInterrupted: () => void;
}) {
  const { me, offline } = useShell();
  const queue = useDeviceQueue();
  const now = useMinuteClock();
  const userId = me?.user_id ?? "";
  const [mode, setMode] = useState<CaptureMode | null>(null);
  const [cardSheet, setCardSheet] = useState(false);
  const [card, setCard] = useState<SavedCard | null>(null);
  useCustomerOpen(card !== null);
  const [micError, setMicError] = useState<MicError | null>(null);
  const [lowStorage, setLowStorage] = useState(false);
  const [reminderDay, setReminderDay] = useState<string | null>("unknown");
  // 最后一张提示卡关掉后焦点落在“刚刚记的”标题上（EA-21）。
  const recentTitle = useRef<HTMLHeadingElement>(null);
  const focusRecent = useCallback(() => recentTitle.current?.focus(), []);

  const numbers = useHomeNumbers();
  // 从别的页面回到首页时重新读取；第一次打开时外壳自己会读，这时还没有人听，不会读两次。
  useEffect(() => countsChanged("opened"), []);

  useEffect(() => {
    let active = true;
    void storageLow().then((low) => active && setLowStorage(low));
    void getMeta<string>(reminderKey(userId))
      .catch(() => null)
      .then((day) => active && setReminderDay(day));
    return () => {
      active = false;
    };
  }, [userId, queue.items.length]);

  // 开始新录音：上一条“录音被打断”不再需要。
  const startVoice = () => {
    dismissInterrupted();
    setMode("voice");
  };

  const mine = queue.items.filter((item) => item.exhibitionId === exhibition.id);
  const banner = chooseHomeBanner(
    queue.items,
    now,
    catchUpCount(queue.items, now, queue),
    lowStorage,
    reminderDay === "unknown" || reminderDay === phoneDay(now),
  );

  // “第 5 天起的提醒”当天点过“立即同步”或离开过记录首页就不再出现（按手机日历日，按账号记）。
  const showedReminder = banner?.kind === "reminder";
  useEffect(() => {
    if (!showedReminder || !userId) return;
    return () => {
      void setMeta(reminderKey(userId), phoneDay(Date.now())).catch(() => undefined);
    };
  }, [showedReminder, userId]);

  const sync = () => {
    if (showedReminder) {
      void setMeta(reminderKey(userId), phoneDay(Date.now())).catch(() => undefined);
      setReminderDay(phoneDay(Date.now()));
    }
    queue.openPanel({ sync: true });
  };

  const onDone = useCallback(
    (done: CaptureDone) => {
      setMode(null);
      if (done.kind === "mic_error") {
        setMicError(done.error);
        return;
      }
      if (done.kind === "not_recorded") onNotRecorded(NOT_RECORDED_TEXT[done.why]);
      if (done.kind !== "saved") return;
      setCard(null);
      setMicError(null);
      onSaved(
        done.interrupted && done.durationMs !== null
          ? `录音被打断，已存下 ${durationLabel(done.durationMs)}。`
          : null,
      );
    },
    [onSaved, onNotRecorded],
  );

  const cardFlow = me?.data_flow?.card ?? null;
  const micBanner = micError ? (
    <Banner
      tone="alert"
      title="麦克风未授权"
      action={<BannerAction onClick={startVoice}>再试一次</BannerAction>}
    >
      {/* 刚拍完名片的那一屏（card）没有“拍名片”按钮，不写（states.md §1，08-02）。 */}
      {micError === "denied" && cardFlow && !card
        ? MIC_TEXT.denied.replace("可以先打字。", "可以先打字或拍名片。")
        : MIC_TEXT[micError]}
    </Banner>
  ) : null;
  const capture = (
    <>
      <CaptureFlow
        mode={mode}
        target={{ kind: "inbox" }}
        captureGroupId={card?.item.captureGroupId}
        exhibitionName={exhibition.name}
        userId={userId}
        dataFlow={me?.data_flow ?? null}
        online={queue.online}
        onDone={onDone}
      />
      <CardCapture
        open={cardSheet}
        dataFlow={me?.data_flow ?? null}
        target={{ kind: "inbox" }}
        replace={card?.item}
        onClose={() => setCardSheet(false)}
        onSaved={(saved) => {
          setCardSheet(false);
          setMicError(null);
          clearNotRecorded();
          setCard(saved);
        }}
      />
    </>
  );
  if (card)
    return (
      <>
        <CardSavedPage
          key={card.item.id}
          card={card}
          notice={micBanner}
          onRetake={() => setCardSheet(true)}
          onVoice={startVoice}
          onType={() => setMode("text")}
          onLeave={() => {
            setMicError(null);
            setCard(null);
          }}
        />
        {capture}
      </>
    );
  const hasBanner = Boolean(banner) || Boolean(micError);

  // 单列网格用 minmax(0, 1fr)：长客户名、横幅不能把整页撑宽（Designer PR #49 复核第 3 处）。
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      {micBanner ?? (
        <HomeBannerView banner={banner} now={now} online={queue.online} onSync={sync} />
      )}

      <dl className="m-0 grid grid-cols-3 gap-2" aria-label="今天的数字">
        {(
          [
            ["今天已记", numbers?.recordedToday],
            ["等你处理", numbers?.needsAction],
            ["已确认", numbers?.confirmed],
          ] as const
        ).map(([label, value]) => (
          <div
            key={label}
            className="rounded-md border border-line bg-surface px-3 py-2 text-center"
          >
            <dd className="m-0 font-num text-name font-bold tabular-nums text-ink">
              {value ?? "—"}
            </dd>
            <dt className="text-meta text-muted">{label}</dt>
          </div>
        ))}
      </dl>

      <button
        type="button"
        onClick={startVoice}
        className={cx(
          "grid w-full cursor-pointer place-items-center gap-1 rounded-lg bg-booth text-white",
          hasBanner ? "min-h-40" : "min-h-50",
          focusRing,
        )}
      >
        <span
          aria-hidden="true"
          className="grid size-14 place-items-center rounded-full bg-white/20 [&>svg]:size-7"
        >
          <MicIcon />
        </span>
        <span className="text-name font-bold">说一位客户</span>
        <span className="text-meta text-[#E3EFE8]">
          {micError
            ? "麦克风未授权"
            : queue.online && !offline
              ? "点一下开始，说完再点一下"
              : "离线也能录，先存在手机上"}
        </span>
      </button>
      <div className={cx("grid gap-2.5", cardFlow && "grid-cols-2")}>
        <SecondaryEntry label="打字记录" hint="不方便说话时" onClick={() => setMode("text")} />
        {cardFlow ? (
          <SecondaryEntry
            label="拍名片"
            hint={queue.online && !offline ? "自动填联系方式" : "联网后识别"}
            onClick={() => setCardSheet(true)}
          />
        ) : null}
      </div>

      <HomeTips exhibition={exhibition} now={now} focusAfterLast={focusRecent} />

      <section aria-labelledby="recent-title" className="grid grid-cols-[minmax(0,1fr)] gap-2">
        <div className="flex items-center justify-between">
          <h2
            id="recent-title"
            ref={recentTitle}
            tabIndex={-1}
            className="m-0 text-title font-bold outline-none"
          >
            {mine.length ? `还在手机上 ${mine.length} 条` : "刚刚记的"}
          </h2>
          <Link href="/inbox" className="text-meta font-semibold text-booth-deep">
            全部待处理{numbers ? ` ${numbers.needsAction}` : ""}
          </Link>
        </div>
        {mine.length ? (
          <ul className="m-0 list-none divide-y divide-line rounded-md border border-line bg-surface p-0">
            {mine.map((item) => {
              const chip = listChip(item, { now, online: queue.online, inFlight: queue.inFlight });
              return (
                <li key={item.id} className="flex items-center justify-between gap-2 px-3 py-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="m-0 line-clamp-2 text-body font-semibold [overflow-wrap:anywhere]">
                      {itemTitle(item).split(" · ")[0]}
                    </p>
                    <p className="m-0 text-meta text-muted">
                      <KeepTogether text={itemMeta(item, now)} />
                    </p>
                  </div>
                  <StatusChip tone={TONE[chip.tone]} spinner={chip.spinner}>
                    {chip.text}
                  </StatusChip>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="m-0 text-meta text-muted">
            {/* 手机存储还没读出来或读不出来时，不知道有没有，就不说（和顶部胶囊同一条规则）。 */}
            {queue.ready && !queue.unavailable ? "这台手机上没有没上传的内容。" : null}
            记下的客户转写好后会出现在“待处理”里。
          </p>
        )}
        {mine.length ? (
          <p className="m-0 text-meta text-muted">已存的内容不会因为刷新或关掉浏览器而丢失。</p>
        ) : null}
      </section>

      {capture}
    </div>
  );
}

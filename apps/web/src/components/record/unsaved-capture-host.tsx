"use client";

/**
 * 没存进手机的内容（样稿 08-05；M1 item 184、197）：
 * - 录音：“这段录音没存进手机”面板、从面板进的打字页、放弃的确认；
 * - 名片照片（样稿 25-22，EA-09）：“这张名片没存进手机”，同一个面板，同样能再存、改为打字、放弃；
 * - 打的字：打字屏，字还在框里、有失败那一行。没有阻断面板，因为字要能接着改；✕ 就是放弃的出口。
 *
 * 同时有几份没存成时一份一份来：先没存成的先显示，存成或放弃以后轮到下一份。
 *
 * 外壳里只有一个，一直挂着。内容在 `lib/local-queue/unsaved-capture.ts` 里，页面怎么换都还在；
 * 这个组件也不随页面卸载，在哪一页都马上显示，所以后退几步时它一直盖在上面，中间落到的页面点不到。
 *
 * 用户离开了采集那一页时怎么回来：
 * 1. 后退（包括一次好几步）：`stayOnBack` 一步步前进回原来那条历史记录；
 * 2. 走不回来，或这时那一页早已不在（存的时候已经离开、重新登录后）：连得上服务器时在它后面打开那一页；
 *    连不上就留在这里，照样能存。用户在这一页上正在记别的内容时也留在这里，等那一条结束再回去。
 *
 * 存成以后由当时在屏幕上的 `CaptureFlow` 出“已存到手机”的提示（`onUnsavedSaved`）；
 * 用户在别的页面上存的，由 `FlashNotice` 出：标签页上马上显示，没有底部导航的页面留到下一个标签页。
 */
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  replaceCard,
  replaceRecording,
  replaceWithText,
  saveCard,
  saveText,
} from "@/lib/local-queue/store";
import {
  deleteUnsavedDraft,
  discardUnsaved,
  dropUnsavedOfOthers,
  finishUnsaved,
  getUnsaved,
  keepTyped,
  subscribeUnsaved,
  usePageInUse,
  useUnsaved,
  type UnsavedCapture,
  type UnsavedCard,
  type UnsavedRecording,
  type UnsavedSaved,
  type UnsavedText,
} from "@/lib/local-queue/unsaved-capture";
import { showFlashNotice } from "@/lib/flash-notice";
import { loginReachable } from "@/lib/sign-out";
import { useDeviceQueue } from "../device/device-queue";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { Sheet } from "../ui/sheet";
import { onStay, renewStay, stayOnBack, useBackAttempt } from "../ui/use-stay-on-back";
import {
  CARD_SAVED_FOR_LEAD_TEXT,
  RecordingView,
  SAVED_FOR_LEAD_TEXT,
  SAVED_TEXT,
  TypingScreen,
} from "./capture-flow";

/** 换页面后等这么久再看停在哪一页。 */
const SETTLE_MS = 1000;

/**
 * 已经留住了后退：从有第一份起，到一份都没有为止只留一次。一份接一份时中间不放开，否则刚退掉多放的
 * 那条历史记录又要再放，两步会撞在一起。放在模块里而不是组件里：后退可能经过外壳之外的页面
 * （例如 /join），那时这个组件会卸载，仍然要能走回来。
 */
let guarding = false;

function guardBack(): void {
  if (guarding || !getUnsaved().length) return;
  guarding = true;
  const release = stayOnBack();
  const unsubscribe = subscribeUnsaved(() => {
    if (getUnsaved().length) return;
    unsubscribe();
    guarding = false;
    release();
  });
}

/** 每一份一个 React key：轮到下一份时界面从头开始，不带着上一份的字和“正在存”。 */
const keys = new WeakMap<UnsavedCapture, number>();
let lastKey = 0;
function keyOf(capture: UnsavedCapture): number {
  const key = keys.get(capture) ?? (lastKey += 1);
  keys.set(capture, key);
  return key;
}

const pathnameOf = (path: string) => path.split("?")[0];

export function UnsavedCaptureHost({ userId }: { userId: string }) {
  const held = useUnsaved();
  const pathname = usePathname();
  const router = useRouter();
  const { online } = useDeviceQueue();
  const pageInUse = usePageInUse();
  // 别的账号的内容一次都不显示，随后清掉。
  const mine = held.find((capture) => capture.context.ownerUserId === userId) ?? null;

  useEffect(() => dropUnsavedOfOthers(userId), [userId, held]);

  useEffect(() => {
    if (mine) guardBack();
  }, [mine]);

  // 每次换页面后等一会儿（后退时正在一步步前进回来），再看停在了哪里。
  useEffect(() => {
    if (!mine) return;
    let active = true;
    const timer = window.setTimeout(async () => {
      if (window.location.pathname === pathnameOf(mine.path)) {
        renewStay();
        return;
      }
      // 这一页上正在录、正在打字或有没保存的修改：不换页，结束以后（`pageInUse` 变了）再来看。
      if (pageInUse) return;
      // 连不上时绝不换页面：Next 取不到页面数据就改成整页打开（fetch-server-response.js 的 catch），
      // 会丢掉这一份。界面已经在眼前，不回那一页也能存；连上以后再回去。
      if (!(await loginReachable()) || !active) return;
      if (onStay()) router.replace(mine.path);
      else router.push(mine.path);
    }, SETTLE_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [mine, pathname, online, pageInUse, router]);

  if (!mine) return null;
  // 这里在页面骨架（AppPage）外面，字体、行高、文字颜色要自己带上，不然用的是 body 的系统字体。
  return (
    <div className="contents font-sans text-body text-ink">
      {mine.kind === "voice" ? (
        <UnsavedRecordingScreen key={keyOf(mine)} capture={mine} />
      ) : mine.kind === "card" ? (
        <UnsavedCardScreen key={keyOf(mine)} capture={mine} />
      ) : (
        <UnsavedTextScreen key={keyOf(mine)} capture={mine} />
      )}
    </div>
  );
}

/** 存成了。采集那一页不在屏幕上时没有人出提示，在这里补上；录音只有一句，文字和名片给客户补充时各有原来的那句。 */
function finishAndTell(capture: UnsavedCapture, done: UnsavedSaved): void {
  if (!finishUnsaved(capture, done)) return;
  const kind = capture.context.target.kind === "lead" ? done.item.captureKind : null;
  showFlashNotice(
    kind === "text" ? SAVED_FOR_LEAD_TEXT : kind === "card" ? CARD_SAVED_FOR_LEAD_TEXT : SAVED_TEXT,
  );
}

/** 打的字没存成：字能接着改、能再存。后退和 ✕ 一样，有字先问，只有“放弃”才离开。 */
function UnsavedTextScreen({ capture }: { capture: UnsavedText }) {
  const queue = useDeviceQueue();
  const { context, replaceItemId } = capture;

  async function save(text: string) {
    if (replaceItemId) {
      await replaceWithText(replaceItemId, text);
      finishUnsaved(capture, null);
    } else {
      const item = await saveText(context, text);
      finishAndTell(capture, { kind: "saved", item, interrupted: false, durationMs: null });
    }
    queue.kick(replaceItemId ?? undefined);
  }

  return (
    <TypingScreen
      target={context.target}
      held={{
        failedText: capture.typed,
        stillKept: "",
        save,
        keep: (text) => keepTyped(capture, text),
        leave: () => void discardUnsaved(capture),
      }}
    />
  );
}

function UnsavedRecordingScreen({ capture }: { capture: UnsavedRecording }) {
  const queue = useDeviceQueue();
  // 打的字也没存成过：重新挂载时先回到打字页，那是用户离开时所在的界面。
  const [typing, setTyping] = useState(() => capture.typed !== null);
  const { context } = capture;

  /** 文字写进手机队列之后才清空录音；写入失败会抛出，录音原样留着，打字页照常提示。 */
  async function saveTyped(text: string) {
    const item = await saveText(context, text);
    finishAndTell(capture, { kind: "saved", item, interrupted: false, durationMs: null });
    await deleteUnsavedDraft(capture);
    queue.kick();
  }

  /** 用停止那一刻的时长和首次保存时间整段写入；半截草稿在同一事务里去掉。 */
  async function saveAgain() {
    const { draftId, audio, durationMs, firstSavedAt, interrupted } = capture;
    const item = await replaceRecording(context, draftId, audio, durationMs, firstSavedAt);
    finishAndTell(capture, { kind: "saved", item, interrupted, durationMs });
    queue.kick();
  }

  if (typing)
    return (
      <TypingScreen
        target={context.target}
        held={{
          failedText: capture.typed,
          stillKept: "录音还在。",
          save: saveTyped,
          keep: (text) => keepTyped(capture, text),
          leave: () => {
            keepTyped(capture, null);
            setTyping(false);
          },
        }}
      />
    );
  return (
    <RecordingView
      exhibitionName={capture.exhibitionName}
      target={context.target}
      elapsed={capture.durationMs}
    >
      <WriteFailedSheet
        copy={RECORDING_COPY}
        onSaveAgain={saveAgain}
        onType={() => setTyping(true)}
        onGiveUp={() => void discardUnsaved(capture)}
      />
    </RecordingView>
  );
}

/** 名片照片没存成（25-22）。没有自己的背景：面板下面就是拍名片的那一页。 */
function UnsavedCardScreen({ capture }: { capture: UnsavedCard }) {
  const queue = useDeviceQueue();
  const [typing, setTyping] = useState(() => capture.typed !== null);
  const { context, photo, replace, textReplacesId, firstSavedAt } = capture;

  /** 文字写进手机之后才放掉照片；写入失败会抛出，照片原样留着。 */
  async function saveTyped(text: string) {
    if (textReplacesId) {
      await replaceWithText(textReplacesId, text);
      finishUnsaved(capture, null);
    } else {
      const item = await saveText(context, text);
      finishAndTell(capture, { kind: "saved", item, interrupted: false, durationMs: null });
    }
    queue.kick(textReplacesId ?? undefined);
  }

  async function saveAgain() {
    const item = replace
      ? await replaceCard(replace, photo)
      : await saveCard(context, photo, firstSavedAt);
    finishAndTell(capture, { kind: "saved", item, interrupted: false, durationMs: null });
    queue.kick();
  }

  if (typing)
    return (
      <TypingScreen
        target={context.target}
        held={{
          failedText: capture.typed,
          stillKept: "照片还在。",
          save: saveTyped,
          keep: (text) => keepTyped(capture, text),
          leave: () => {
            keepTyped(capture, null);
            setTyping(false);
          },
        }}
      />
    );
  return (
    <WriteFailedSheet
      copy={CARD_COPY}
      onSaveAgain={saveAgain}
      onType={() => setTyping(true)}
      onGiveUp={() => void discardUnsaved(capture)}
    />
  );
}

type FailedCopy = {
  title: string;
  description: string;
  giveUp: string;
  confirmTitle: string;
  confirmDescription: string;
};

const RECORDING_COPY: FailedCopy = {
  title: "这段录音没存进手机",
  description: "手机存储写入失败，录音还在这一页上。请先别关掉页面。",
  giveUp: "放弃这段录音",
  confirmTitle: "放弃这段录音？",
  confirmDescription: "这段录音会被删除，不能恢复。",
};

const CARD_COPY: FailedCopy = {
  title: "这张名片没存进手机",
  description: "手机存储写入失败，照片还在这一页上。请先别关掉页面。",
  giveUp: "放弃这张名片",
  confirmTitle: "放弃这张名片？",
  confirmDescription: "这张照片会被删除，不能恢复。",
};

function WriteFailedSheet({
  copy,
  onSaveAgain,
  onType,
  onGiveUp,
}: {
  copy: FailedCopy;
  /** 存成时这个面板随之卸载；失败时抛出，面板留着。 */
  onSaveAgain: () => Promise<void>;
  onType: () => void;
  onGiveUp: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const saveRef = useRef<HTMLButtonElement>(null);
  const keepRef = useRef<HTMLButtonElement>(null);

  // 确认就地换进来时焦点在“先不放弃”，换回去在“再存一次”。
  useEffect(() => {
    (confirming ? keepRef : saveRef).current?.focus();
  }, [confirming]);

  // “先不放弃”、Esc、点遮罩、后退、被浏览器强行关掉：都回到面板原来的内容，绝不算放弃。
  const keep = () => setConfirming(false);
  useBackAttempt(keep);

  return (
    <Sheet
      open
      busy={saving}
      onClose={keep}
      title={confirming ? copy.confirmTitle : copy.title}
      description={confirming ? copy.confirmDescription : copy.description}
      alert
      hideClose
    >
      {confirming ? (
        <div key="confirm" className="grid gap-2">
          <Button variant="danger-solid" size="lg" block onClick={onGiveUp}>
            {copy.giveUp}
          </Button>
          <Button ref={keepRef} variant="secondary" block onClick={keep}>
            先不放弃
          </Button>
        </div>
      ) : (
        <div key="panel" className="grid gap-2">
          <Button
            ref={saveRef}
            size="lg"
            block
            loading={saving}
            onClick={async () => {
              setSaving(true);
              await onSaveAgain().catch(() => undefined);
              setSaving(false);
            }}
          >
            再存一次
          </Button>
          <Button variant="secondary" block onClick={onType}>
            改为打字记下要点
          </Button>
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className={cx(
              "min-h-11 cursor-pointer justify-self-center bg-transparent px-3 text-meta text-ink-2 underline in-data-sheet-busy:cursor-not-allowed in-data-sheet-busy:text-muted",
              focusRing,
            )}
          >
            {copy.giveUp}
          </button>
        </div>
      )}
    </Sheet>
  );
}

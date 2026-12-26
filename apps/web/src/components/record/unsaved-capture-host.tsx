"use client";

/**
 * “这段录音没存进手机”（样稿 08-05；M1 item 184、197）：面板、从面板进的打字页、放弃的确认。
 *
 * 外壳里只有一个，一直挂着。录音在 `lib/local-queue/unsaved-capture.ts` 里，页面怎么换都还在；
 * 这个组件也不随页面卸载，所以后退几步时面板一直盖在上面，中间落到的页面点不到。
 *
 * 用户离开了录音那一页时怎么回来：
 * 1. 后退（包括一次好几步）：`stayOnBack` 一步步前进回原来那条历史记录；
 * 2. 走不回来，或这时录音页早已不在（存的时候已经离开、重新登录后）：直接打开录音那一页。
 *
 * 存成以后由当时在屏幕上的 `CaptureFlow` 出“已存到手机”的提示（`onUnsavedSaved`）。
 */
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { replaceRecording, saveText } from "@/lib/local-queue/store";
import {
  deleteUnsavedDraft,
  discardUnsaved,
  dropUnsavedOfOthers,
  finishUnsaved,
  getUnsaved,
  subscribeUnsaved,
  useUnsaved,
  type UnsavedCapture,
} from "@/lib/local-queue/unsaved-capture";
import { useDeviceQueue } from "../device/device-queue";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { Sheet } from "../ui/sheet";
import { stayOnBack, useBackAttempt } from "../ui/use-stay-on-back";
import { RecordingView, TypingScreen } from "./capture-flow";

/** 前进回来最多等这么久；还没回到录音那一页就直接打开它。 */
const RETURN_FALLBACK_MS = 1000;

/**
 * 已经为哪一份内容留住了后退。放在模块里而不是组件里：后退可能经过外壳之外的页面（例如 /join），
 * 那时这个组件会卸载，仍然要能走回来。内容清空时自己放开。
 */
let guarded: UnsavedCapture | null = null;

function guardBack(capture: UnsavedCapture): void {
  if (guarded === capture) return;
  guarded = capture;
  const release = stayOnBack();
  const unsubscribe = subscribeUnsaved(() => {
    if (getUnsaved() === capture) return;
    unsubscribe();
    if (guarded === capture) guarded = null;
    release();
  });
}

const isGuarded = (capture: UnsavedCapture) => guarded === capture;

const pathnameOf = (path: string) => path.split("?")[0];

export function UnsavedCaptureHost({ userId }: { userId: string }) {
  const held = useUnsaved();
  const pathname = usePathname();
  const router = useRouter();
  // 别的账号的录音一次都不显示，随后清掉。
  const mine = held?.context.ownerUserId === userId ? held : null;
  const onPage = mine !== null && pathname === pathnameOf(mine.path);
  // 正在走回来的途中面板也一直显示；还没到过录音页的（见文件头第 2 点）等到了再显示。
  const visible = mine !== null && (onPage || isGuarded(mine));

  useEffect(() => dropUnsavedOfOthers(userId), [userId, held]);

  useEffect(() => {
    if (mine && onPage) guardBack(mine);
  }, [mine, onPage]);

  useEffect(() => {
    if (!mine || onPage) return;
    const timer = window.setTimeout(
      () => {
        // 地址已经回来了、只是页面还没画完：不用再打开一次。
        if (window.location.pathname !== pathnameOf(mine.path)) router.push(mine.path);
      },
      isGuarded(mine) ? RETURN_FALLBACK_MS : 0,
    );
    return () => window.clearTimeout(timer);
  }, [mine, onPage, pathname, router]);

  // 面板还没显示、正要去录音那一页：这一页上的按钮先点不到。
  const covering = mine !== null && !visible;
  useLayoutEffect(() => {
    if (!covering) return;
    document.body.inert = true;
    return () => {
      document.body.inert = false;
    };
  }, [covering]);

  if (!mine || !visible) return null;
  return <UnsavedRecordingScreen key={`${mine.firstSavedAt}`} capture={mine} />;
}

function UnsavedRecordingScreen({ capture }: { capture: UnsavedCapture }) {
  const queue = useDeviceQueue();
  const [typing, setTyping] = useState(false);
  const { context } = capture;

  /** 文字写进手机队列之后才清空录音；写入失败会抛出，录音原样留着，打字页照常提示。 */
  async function saveTyped(text: string) {
    const item = await saveText(context, text);
    finishUnsaved(capture, { kind: "saved", item, interrupted: false, durationMs: null });
    await deleteUnsavedDraft(capture);
    queue.kick();
  }

  /** 用停止那一刻的时长和首次保存时间整段写入；半截草稿在同一事务里去掉。 */
  async function saveAgain() {
    const { draftId, audio, durationMs, firstSavedAt, interrupted } = capture;
    const item = await replaceRecording(context, draftId, audio, durationMs, firstSavedAt);
    finishUnsaved(capture, { kind: "saved", item, interrupted, durationMs });
    queue.kick();
  }

  if (typing)
    return (
      <TypingScreen
        target={context.target}
        behindIt={{ save: saveTyped, onBack: () => setTyping(false) }}
      />
    );
  return (
    <RecordingView
      exhibitionName={capture.exhibitionName}
      target={context.target}
      elapsed={capture.durationMs}
    >
      <WriteFailedSheet onSaveAgain={saveAgain} onType={() => setTyping(true)} />
    </RecordingView>
  );
}

function WriteFailedSheet({
  onSaveAgain,
  onType,
}: {
  /** 存成时这个面板随之卸载；失败时抛出，面板留着。 */
  onSaveAgain: () => Promise<void>;
  onType: () => void;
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
      title={confirming ? "放弃这段录音？" : "这段录音没存进手机"}
      description={
        confirming
          ? "这段录音会被删除，不能恢复。"
          : "手机存储写入失败，录音还在这一页上。请先别关掉页面。"
      }
      alert
      hideClose
    >
      {confirming ? (
        <div key="confirm" className="grid gap-2">
          <Button variant="danger-solid" size="lg" block onClick={() => void discardUnsaved()}>
            放弃这段录音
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
            放弃这段录音
          </button>
        </div>
      )}
    </Sheet>
  );
}

"use client";

/**
 * 拍名片（EA-09；样稿 06；Designer 2026-12-25 定稿）。
 *
 * - `CardCapture`：底部面板“拍照 / 从相册选”，用系统相机，不做应用内取景。没看过当前的数据去向说明时，
 *   点了按钮先出说明，确认后再进相机或相册。照片在手机上处理好、存进本机
 *   队列后调用 `onSaved`；和录音一样，存下之前不碰网络。照片发给谁的那一行一直显示，按 `data_flow` 写；
 * - `CardSavedPage`：从首页拍完之后的一屏（06-02）。从这里的两个按钮说的或打的，和名片算同一位客户；
 *   离开这一屏就结束，首页上不留状态。
 *
 * 照片没存进手机时交给 `unsaved-capture.ts`，这里就结束：面板（25-22）、再存、改为打字、放弃都在外壳里的
 * `UnsavedCaptureHost`，这一页怎么离开照片都不丢（和录音同一套）。之后存成了，再从这里调用 `onSaved`。
 *
 * 照片只在本机队列（IndexedDB）和这个标签页的内存里；识别出文字后队列里的照片在同一事务里删掉。
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { cardPhotoLine, type DataFlow } from "@/content/data-use-notice";
import { CardPhotoError, prepareCardPhoto, type CardPhotoProblem } from "@/lib/card-photo";
import { getItem, replaceCard, saveCard, subscribe } from "@/lib/local-queue/store";
import type {
  CaptureContext,
  ItemTarget,
  LocalItem,
  TranscribeFailure,
} from "@/lib/local-queue/types";
import {
  holdUnsaved,
  onUnsavedSaved,
  pageInUse,
  useKeepPage,
} from "@/lib/local-queue/unsaved-capture";
import { useDeviceQueue } from "../device/device-queue";
import { Button } from "../ui/button";
import { cx, focusRing } from "../ui/cx";
import { Sheet } from "../ui/sheet";
import { DataUseSheet, noticeNeeded, rememberNotice } from "./capture-flow";

type Source = "camera" | "album";

export type SavedCard = { item: LocalItem; photo: Blob };

const PROBLEM: Record<CardPhotoProblem, string> = {
  not_image: "这个文件不是图片，请换一张。",
  unusable: "这张照片处理不了，请重拍。",
  too_large: "这张照片太大，处理不了。请重拍，或换一张。",
};

const currentPath = () => window.location.pathname + window.location.search;

/** “重拍”沿用原来那一条的账号、展会、目标和组。 */
function contextOf(item: LocalItem): CaptureContext {
  const { ownerUserId, teamId, teamName, membershipEpoch, exhibitionId, exhibitionTimeZone } = item;
  const { target, captureGroupId } = item;
  return {
    ownerUserId,
    teamId,
    teamName,
    membershipEpoch,
    exhibitionId,
    exhibitionTimeZone,
    target,
    captureGroupId,
  };
}

export function CardCapture({
  open,
  dataFlow,
  target,
  replace,
  typingReplaces = false,
  onClose,
  onSaved,
}: {
  open: boolean;
  dataFlow: DataFlow | null;
  target: ItemTarget;
  /** “重拍”：新照片代替这一条。 */
  replace?: LocalItem | null;
  /** “重拍”没存进手机、改为打字时：文字代替 `replace` 那一条（待处理）；默认是同一组里新的一条。 */
  typingReplaces?: boolean;
  onClose: () => void;
  /** 存进手机了；没存成过、后来在面板里再存成的也调用。 */
  onSaved: (saved: SavedCard) => void;
}) {
  const queue = useDeviceQueue();
  const camera = useRef<HTMLInputElement>(null);
  const album = useRef<HTMLInputElement>(null);
  const [working, setWorking] = useState<Source | null>(null);
  /** 说明确认后要打开哪一个。 */
  const [asking, setAsking] = useState<Source | null>(null);
  const [mustAsk, setMustAsk] = useState(true);
  const userId = queue.userId ?? "";
  const flow = dataFlow?.card ?? null;
  const [problem, setProblem] = useState<CardPhotoProblem | null>(null);

  useKeepPage(open);

  // 没存进手机的照片后来存成了：和这里自己存成时一样告诉调用方。
  const savedRef = useRef(onSaved);
  useEffect(() => {
    savedRef.current = onSaved;
  });
  useEffect(
    () =>
      onUnsavedSaved((capture, { item }) => {
        if (capture.kind !== "card" || item.captureKind !== "card") return false;
        // 在别的页面上存的，或这一页正在记另一条：不认领，免得把那一条关掉；提示由外壳来出。
        if (capture.path !== currentPath() || pageInUse()) return false;
        savedRef.current({ item, photo: capture.photo });
        return true;
      }),
    [],
  );

  // 面板打开时就查好要不要先出说明：点按钮时必须立刻打开相机，中间隔着异步读取，浏览器会当成不是用户点的。
  useEffect(() => {
    if (!open) return;
    let active = true;
    void noticeNeeded(userId, dataFlow).then((needed) => active && setMustAsk(needed));
    return () => {
      active = false;
    };
  }, [open, userId, dataFlow]);

  function pick(source: Source) {
    (source === "camera" ? camera : album).current?.click();
  }

  function close() {
    setAsking(null);
    setProblem(null);
    onClose();
  }

  // 在相机或相册里取消：回到原来的地方，面板关掉，不提示。用原生监听并拦住冒泡：
  // 这个事件会冒泡到 <dialog>，和 Esc 的 cancel 同名。
  const closeRef = useRef(close);
  useEffect(() => {
    closeRef.current = close;
  });
  useEffect(() => {
    const inputs = [camera.current, album.current];
    const cancelled = (event: Event) => {
      event.stopPropagation();
      closeRef.current();
    };
    for (const input of inputs) input?.addEventListener("cancel", cancelled);
    return () => {
      for (const input of inputs) input?.removeEventListener("cancel", cancelled);
    };
  }, []);

  async function chosen(input: HTMLInputElement, source: Source) {
    const file = input.files?.[0];
    input.value = ""; // 同一张照片可以再选一次
    if (!file) return;
    // 处理和写入期间用户可能已经离开：记住选照片时所在的页面、账号和展会。
    const path = currentPath();
    const context = replace ? contextOf(replace) : queue.captureContext(target);
    setWorking(source);
    setProblem(null);
    try {
      if (!context) throw new Error("没有当前展会");
      const photo = await prepareCardPhoto(file);
      const firstSavedAt = Date.now();
      let item: LocalItem;
      try {
        item = replace ? await replaceCard(replace, photo) : await saveCard(context, photo);
      } catch {
        close();
        holdUnsaved({
          kind: "card",
          context,
          path,
          photo,
          firstSavedAt,
          replace: replace ?? null,
          textReplacesId: typingReplaces && replace ? replace.id : null,
          typed: null,
        });
        return;
      }
      queue.kick();
      onSaved({ item, photo });
    } catch (error) {
      setProblem(error instanceof CardPhotoError ? error.problem : "unusable");
    } finally {
      setWorking(null);
    }
  }

  return (
    <>
      <Sheet open={open && asking === null} onClose={close} title="拍名片" busy={working !== null}>
        <div className="grid gap-2">
          {problem ? (
            <p role="alert" className="m-0 text-meta text-alert-ink">
              {PROBLEM[problem]}
            </p>
          ) : null}
          <Button
            size="lg"
            block
            loading={working === "camera"}
            onClick={() => (mustAsk ? setAsking("camera") : pick("camera"))}
          >
            拍照
          </Button>
          <Button
            variant="secondary"
            block
            loading={working === "album"}
            onClick={() => (mustAsk ? setAsking("album") : pick("album"))}
          >
            从相册选
          </Button>
          {flow ? <p className="m-0 text-meta text-muted">{cardPhotoLine(flow)}</p> : null}
          <input
            ref={camera}
            type="file"
            accept="image/*"
            capture="environment"
            hidden
            data-testid="card-camera"
            onChange={(event) => void chosen(event.currentTarget, "camera")}
          />
          <input
            ref={album}
            type="file"
            accept="image/*"
            hidden
            data-testid="card-album"
            onChange={(event) => void chosen(event.currentTarget, "album")}
          />
        </div>
      </Sheet>
      <DataUseSheet
        open={open && asking !== null}
        before="card"
        flow={dataFlow}
        onAccept={() => {
          rememberNotice(userId, dataFlow);
          setMustAsk(false);
          if (asking) pick(asking);
          setAsking(null);
        }}
        onDecline={close}
      />
    </>
  );
}

type CardState = "waiting" | "retrying" | "recognized" | TranscribeFailure;

/**
 * 这张名片现在怎样了。不在队列里 = 已经识别并传上去了（文字写回之后才会删）。
 * `limited`：服务器说请求太频繁（429），等一会儿会自动再试，和暂时失败写同一句（25-21）。
 */
export function cardState(item: LocalItem | null, limited = false): CardState {
  if (!item || item.text !== null) return "recognized";
  if (item.state === "transcribe_failed") return item.transcribeFailure ?? "failed";
  return item.attempts > 0 || limited ? "retrying" : "waiting";
}

const STATE_TEXT: Record<CardState, string> = {
  waiting: "联网后自动识别。识别完服务器不保留照片。",
  retrying: "暂时识别不了，稍后会自动再试。照片还在手机上。",
  recognized: "已识别，在“待处理”里核对。",
  no_speech: "没认出文字，照片可能太暗或反光。",
  not_configured: "名片识别暂时用不了，请稍后再试。",
  failed: "识别失败。照片还在这台手机上。",
};

export function CardSavedPage({
  card,
  notice,
  onRetake,
  onVoice,
  onType,
  onLeave,
}: {
  card: SavedCard;
  /** 麦克风打不开时的横幅（和首页同一条）。 */
  notice?: ReactNode;
  onRetake: () => void;
  onVoice: () => void;
  onType: () => void;
  onLeave: () => void;
}) {
  const queue = useDeviceQueue();
  const [item, setItem] = useState<LocalItem | null>(card.item);
  // 没网时写“联网后自动识别”，不写等待。
  const state = cardState(item, queue.limited && queue.online);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let active = true;
    const load = () =>
      void getItem(card.item.id)
        .then((latest) => active && setItem(latest))
        .catch(() => undefined);
    load();
    const unsubscribe = subscribe(load);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [card.item.id]);

  // 整屏换了内容：回到顶部，焦点放到标题上，读屏会读“名片已存到手机”。
  useEffect(() => {
    window.scrollTo(0, 0);
    heading.current?.focus();
  }, []);

  // 点底部导航的“记录”时路由不变、页面不会重建：自己接住，等于离开这一屏。
  const leave = useRef(onLeave);
  useEffect(() => {
    leave.current = onLeave;
  });
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest?.('nav a[href="/record"]')) leave.current();
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  return (
    <div data-own-header="" className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <div className="-mx-2 flex items-center gap-1 pt-[env(safe-area-inset-top)]">
        <button
          type="button"
          aria-label="返回"
          onClick={onLeave}
          className={cx(
            "grid size-12 shrink-0 cursor-pointer place-items-center rounded-full bg-transparent text-ink",
            focusRing,
          )}
        >
          <span aria-hidden="true" className="text-title">
            ‹
          </span>
        </button>
        <h2
          ref={heading}
          tabIndex={-1}
          className="m-0 min-w-0 flex-1 text-title font-bold focus:outline-none"
        >
          名片已存到手机
        </h2>
      </div>
      {notice}
      <div className="flex items-center gap-3 rounded-md bg-surface p-3.5">
        {state === "recognized" || state === "no_speech" ? null : <Thumbnail photo={card.photo} />}
        <div className="min-w-0 flex-1">
          <p role="status" className="m-0 text-body text-ink-2">
            {STATE_TEXT[state]}
          </p>
          {state === "recognized" || state === "not_configured" ? null : (
            <button
              type="button"
              onClick={onRetake}
              className={cx(
                "min-h-11 min-w-11 cursor-pointer bg-transparent text-left text-body font-semibold text-booth-deep",
                focusRing,
              )}
            >
              重拍
            </button>
          )}
        </div>
      </div>
      <p className="m-0 mt-1 text-body font-bold">还想说几句吗？</p>
      <div className="grid gap-2.5">
        <Button block onClick={onVoice} className="min-h-18 flex-col gap-0.5">
          说说需求
          <span className="text-meta font-normal">和这张名片记成同一位客户</span>
        </Button>
        <Button variant="secondary" block onClick={onType} className="min-h-18 flex-col gap-0.5">
          打字补充
          <span className="text-meta font-normal">同一位客户</span>
        </Button>
        <Button variant="ghost" block onClick={onLeave}>
          先这样，接待下一位
        </Button>
      </div>
    </div>
  );
}

function Thumbnail({ photo }: { photo: Blob }) {
  const ref = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(photo);
    if (ref.current) ref.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [photo]);
  return (
    // 照片只在内存里（blob 地址），next/image 用不上。
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={ref}
      alt="名片照片"
      className="h-15 w-24 shrink-0 rounded-sm border border-line object-cover"
    />
  );
}

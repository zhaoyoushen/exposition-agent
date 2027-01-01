/**
 * 没存进手机的那一份采集内容（M1 item 197）：手机存储拒绝写入时，录音、名片照片或打的字只剩内存里这一份。
 *
 * 它属于整个应用，不属于录音那一页：一次后退好几步会把那一页卸载，放在组件里的内容就跟着没了。
 * 所以放在模块变量里，和同步引擎一样每个页面（文档）一份。界面在 `record/unsaved-capture-host.tsx`。
 *
 * .NET 类比：像注册成 Singleton 的状态服务，加一个 `Changed` 事件；React 组件用 `useUnsaved()` 订阅。
 * 区别是它只活在这个标签页的内存里，刷新或关掉就没有了，所以存着东西时用浏览器自带的离开确认拦一下。
 *
 * 可以同时有几份：前一段还没写完用户就又记了一段，两段都没存成。按没存成的先后排队，界面显示第一份，
 * 存成或放弃以后轮到下一份；后来的绝不代替前面的。“还有没存的”一律指这一列不空。
 *
 * 只有这几种情况会拿掉一份（后两种整列）：
 * - 存进了手机队列（`finishUnsaved`）：录音或名片照片再存成功，或打的字存下了；
 * - 用户确认放弃（`discardUnsaved`）；
 * - 登录的账号不再是它的主人（`dropUnsavedOfOthers`），或主动退出登录（`forgetUnsaved`）。
 * 点“改为打字”只是换个界面，不清空。从面板进的打字页也没存成时，录音（或照片）和文字都留着（`typed`）。
 */
import { useEffect, useSyncExternalStore } from "react";
import { deleteItems } from "./store";
import type { CaptureContext, LocalItem } from "./types";

/** 每种采集内容都有的部分。 */
type UnsavedBase = {
  /** 采集那一刻的账号、团队、展会和目标；再存时用它，不用“现在”的。 */
  context: CaptureContext;
  /** 开始采集时所在的页面（路径加查询参数）：离开了要带回这里。 */
  path: string;
};

export type UnsavedRecording = UnsavedBase & {
  kind: "voice";
  exhibitionName: string;
  /** 存储里可能留着的半截草稿；存成或放弃时一起删掉。 */
  draftId: string | null;
  /** 首次保存时间（毫秒）：再存多少次都不变。 */
  firstSavedAt: number;
  audio: Blob;
  durationMs: number;
  /** 录音是被打断的（切后台、来电），存成后的提示不同。 */
  interrupted: boolean;
  /** 从面板进的打字页没存成的文字；没有失败过是 null。 */
  typed: string | null;
};

export type UnsavedText = UnsavedBase & {
  kind: "text";
  typed: string;
  /** 待处理里的“改为打字”：文字代替这条录音。 */
  replaceItemId: string | null;
};

/** 名片照片（EA-09）：手机上处理好的 JPEG，还没有写进队列。 */
export type UnsavedCard = UnsavedBase & {
  kind: "card";
  photo: Blob;
  /** 首次保存时间（毫秒）：第一次没存成的时刻，再存多少次都不变。 */
  firstSavedAt: number;
  /** “重拍”：存成后代替这一条。 */
  replace: LocalItem | null;
  /** 从面板打的字代替这一条（待处理里的“重拍”）；null 时文字是新的一条。 */
  textReplacesId: string | null;
  /** 从面板进的打字页没存成的文字；没有失败过是 null。 */
  typed: string | null;
};

export type UnsavedCapture = UnsavedRecording | UnsavedCard | UnsavedText;

/** 存成以后告诉页面的结果，形状和录音页自己存成时一样。 */
export type UnsavedSaved = {
  kind: "saved";
  item: LocalItem;
  interrupted: boolean;
  durationMs: number | null;
};

let held: readonly UnsavedCapture[] = [];
const listeners = new Set<() => void>();
/** 返回 true：这是我这一页的内容，提示由我出。 */
type SavedListener = (capture: UnsavedCapture, done: UnsavedSaved) => boolean;
const savedListeners = new Set<SavedListener>();

/** 刷新、关标签页、后退到别的网站：浏览器自带的确认（文字由浏览器决定）。 */
function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

function set(next: readonly UnsavedCapture[]): void {
  // 比长度就够：每次变化只会加一份或拿掉几份，不会原地换一份。
  if (held.length === next.length) return;
  held = next;
  if (next.length) window.addEventListener("beforeunload", warnBeforeUnload);
  else window.removeEventListener("beforeunload", warnBeforeUnload);
  for (const listener of [...listeners]) listener();
}

const without = (capture: UnsavedCapture) => held.filter((item) => item !== capture);

/** 按没存成的先后；每次变化都是新数组。 */
export function getUnsaved(): readonly UnsavedCapture[] {
  return held;
}

export function subscribeUnsaved(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const NOTHING: readonly UnsavedCapture[] = [];

export function useUnsaved(): readonly UnsavedCapture[] {
  return useSyncExternalStore(subscribeUnsaved, getUnsaved, () => NOTHING);
}

/** 这一页上正在记（录音、打字）或正在改、离开就会丢的内容有几处。 */
let inProgress = 0;

export const pageInUse = () => inProgress > 0;

/**
 * `active` 期间应用不能自己换页去带用户回到没存成的那一页：这一页会卸载，正在记的内容就断了或没了。
 * 面板照样在眼前；结束以后再带回。用户自己离开不受影响。
 */
export function useKeepPage(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const change = (by: number) => {
      inProgress += by;
      for (const listener of [...listeners]) listener();
    };
    change(1);
    return () => change(-1);
  }, [active]);
}

export function usePageInUse(): boolean {
  return useSyncExternalStore(subscribeUnsaved, pageInUse, () => false);
}

/** 还在给同一位客户补内容的界面有几处。 */
let sameCustomer = 0;

export const customerOpen = () => sameCustomer > 0;

/**
 * `active` 期间外壳不能自己换当前展会（登录恢复后的补选，`shell-provider.tsx`）：名片已经存下，用户还能给它
 * 补一句，换了的话同一位客户会分到两个展会。和 `useKeepPage` 分开：登录被拒绝时这一屏照样离开。
 */
export function useCustomerOpen(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    const change = (by: number) => {
      sameCustomer += by;
      for (const listener of [...listeners]) listener();
    };
    change(1);
    return () => change(-1);
  }, [active]);
}

export function useAnyCustomerOpen(): boolean {
  return useSyncExternalStore(subscribeUnsaved, customerOpen, () => false);
}

/** 写入手机失败的那一刻调用：排在最后，前面的都留着。 */
export function holdUnsaved(capture: UnsavedCapture): void {
  set([...held, capture]);
}

/**
 * 记住没存成的文字，之后每改一次调用一次。直接改这一份、不通知订阅者：正在打字的界面自己有最新的字，
 * 这里只给它以后重新挂载时用。`null`：用户放弃了面板后面那一页打的字。
 */
export function keepTyped(capture: UnsavedText, text: string): void;
export function keepTyped(capture: UnsavedRecording | UnsavedCard, text: string | null): void;
export function keepTyped(capture: UnsavedCapture, text: string | null): void {
  (capture as { typed: string | null }).typed = text;
}

/** 这条半截草稿属于某一段还没存成的录音：外壳转正草稿时要跳过它。 */
export function isUnsavedDraft(itemId: string): boolean {
  return held.some((capture) => capture.kind === "voice" && capture.draftId === itemId);
}

/**
 * 内容已经写进手机队列（事务完成之后才能调用）：拿掉这一份，再通知页面出“已存到手机”。
 * `done` 为 null：不用提示（待处理里的“改为打字”，和直接存成时一样）。
 * 返回还缺不缺提示：true 是没有一页认领（用户在别的页面上存的），由调用方来出。
 */
export function finishUnsaved(capture: UnsavedCapture, done: UnsavedSaved | null): boolean {
  set(without(capture));
  if (!done) return false;
  return [...savedListeners].filter((listener) => listener(capture, done)).length === 0;
}

export function onUnsavedSaved(listener: SavedListener): () => void {
  savedListeners.add(listener);
  return () => void savedListeners.delete(listener);
}

/** 删掉半截草稿，免得下次打开当成“被打断的录音”。存储还坏着时删不掉，忽略。 */
export async function deleteUnsavedDraft(capture: UnsavedCapture): Promise<void> {
  if (capture.kind !== "voice" || !capture.draftId) return;
  const { draftId, context } = capture;
  await deleteItems(context.ownerUserId, (item) => item.id === draftId).catch(() => undefined);
}

/** 用户确认放弃这一份：内存里的和存储里的半截都不要了，不能恢复。 */
export async function discardUnsaved(capture: UnsavedCapture): Promise<void> {
  if (!held.includes(capture)) return;
  set(without(capture));
  await deleteUnsavedDraft(capture);
}

/** 换了账号：上一个账号的内容不能留给下一个人。它在存储里的半截草稿属于它自己，不动。 */
export function dropUnsavedOfOthers(userId: string): void {
  set(held.filter((capture) => capture.context.ownerUserId === userId));
}

/** 主动退出登录：整列清空。 */
export function forgetUnsaved(): void {
  set([]);
}

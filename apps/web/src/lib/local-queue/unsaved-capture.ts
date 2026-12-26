/**
 * 没存进手机的那一份采集内容（M1 item 197）：手机存储拒绝写入时，录音只剩内存里这一份。
 *
 * 它属于整个应用，不属于录音那一页：一次后退好几步会把录音页卸载，放在组件里的录音就跟着没了。
 * 所以放在模块变量里，和同步引擎一样每个页面（文档）一份。界面在 `record/unsaved-capture-host.tsx`。
 *
 * .NET 类比：像注册成 Singleton 的状态服务，加一个 `Changed` 事件；React 组件用 `useUnsaved()` 订阅。
 * 区别是它只活在这个标签页的内存里，刷新或关掉就没有了，所以存着东西时用浏览器自带的离开确认拦一下。
 *
 * 只有这几种情况会清空：
 * - 存进了手机队列（`finishUnsaved`）：再存成功，或从面板进的打字页把文字存下了；
 * - 用户确认放弃（`discardUnsaved`）；
 * - 登录的账号不再是它的主人（`dropUnsavedOfOthers`），或主动退出登录（`forgetUnsaved`）。
 * 点“改为打字”只是换个界面，不清空。
 */
import { useSyncExternalStore } from "react";
import { deleteItems } from "./store";
import type { CaptureContext, LocalItem } from "./types";

/** 每种采集内容都有的部分。 */
type UnsavedBase = {
  /** 采集那一刻的账号、团队、展会和目标；再存时用它，不用“现在”的。 */
  context: CaptureContext;
  /** 开始采集时所在的页面（路径加查询参数）：离开了要带回这里。 */
  path: string;
  exhibitionName: string;
  /** 存储里可能留着的半截草稿；存成或放弃时一起删掉。 */
  draftId: string | null;
  /** 首次保存时间（毫秒）：再存多少次都不变。 */
  firstSavedAt: number;
};

export type UnsavedRecording = UnsavedBase & {
  kind: "voice";
  audio: Blob;
  durationMs: number;
  /** 录音是被打断的（切后台、来电），存成后的提示不同。 */
  interrupted: boolean;
};

/** 以后加别的种类（名片照片，EA-09）时在这里加一个分支。 */
export type UnsavedCapture = UnsavedRecording;

/** 存成以后告诉页面的结果，形状和录音页自己存成时一样。 */
export type UnsavedSaved = {
  kind: "saved";
  item: LocalItem;
  interrupted: boolean;
  durationMs: number | null;
};

let held: UnsavedCapture | null = null;
const listeners = new Set<() => void>();
const savedListeners = new Set<(capture: UnsavedCapture, done: UnsavedSaved) => void>();

/** 刷新、关标签页、后退到别的网站：浏览器自带的确认（文字由浏览器决定）。 */
function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}

function set(next: UnsavedCapture | null): void {
  if (held === next) return;
  held = next;
  if (next) window.addEventListener("beforeunload", warnBeforeUnload);
  else window.removeEventListener("beforeunload", warnBeforeUnload);
  for (const listener of [...listeners]) listener();
}

export function getUnsaved(): UnsavedCapture | null {
  return held;
}

export function subscribeUnsaved(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function useUnsaved(): UnsavedCapture | null {
  return useSyncExternalStore(subscribeUnsaved, getUnsaved, () => null);
}

/** 写入手机失败的那一刻调用。 */
export function holdUnsaved(capture: UnsavedCapture): void {
  set(capture);
}

/** 内容已经写进手机队列（事务完成之后才能调用）：清空，再通知页面出“已存到手机”。 */
export function finishUnsaved(capture: UnsavedCapture, done: UnsavedSaved): void {
  if (held === capture) set(null);
  for (const listener of [...savedListeners]) listener(capture, done);
}

export function onUnsavedSaved(
  listener: (capture: UnsavedCapture, done: UnsavedSaved) => void,
): () => void {
  savedListeners.add(listener);
  return () => void savedListeners.delete(listener);
}

/** 删掉半截草稿，免得下次打开当成“被打断的录音”。存储还坏着时删不掉，忽略。 */
export async function deleteUnsavedDraft(capture: UnsavedCapture): Promise<void> {
  const { draftId, context } = capture;
  if (!draftId) return;
  await deleteItems(context.ownerUserId, (item) => item.id === draftId).catch(() => undefined);
}

/** 用户确认放弃：内存里的和存储里的半截都不要了，不能恢复。 */
export async function discardUnsaved(): Promise<void> {
  const capture = held;
  if (!capture) return;
  set(null);
  await deleteUnsavedDraft(capture);
}

/** 换了账号：上一个账号的录音不能留给下一个人。它在存储里的半截草稿属于它自己，不动。 */
export function dropUnsavedOfOthers(userId: string): void {
  if (held && held.context.ownerUserId !== userId) set(null);
}

/** 主动退出登录。 */
export function forgetUnsaved(): void {
  set(null);
}

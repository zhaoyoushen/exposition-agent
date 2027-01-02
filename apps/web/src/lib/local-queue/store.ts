/**
 * 本机内容的读写（技术提案 §2、§3、§7）。每个函数是一个 IndexedDB 事务：要么全写进去，要么全不写。
 *
 * 写入后通知订阅者（同一页面里的 `subscribe`，别的标签页经 `BroadcastChannel`），
 * 页面据此刷新数量、胶囊和列表（ea08b 第 1 点）。
 *
 * 这里只管“存什么、怎么存”，不发网络请求；什么时候上传、怎么判断结果在 `sync.ts`，
 * 什么时候到期删除在 `expiry.ts`。
 */
import { getAllByIndex, requestResult, transaction } from "./db";
import { requestPersistence } from "./persist";
import { DELETED_MAX_AGE_MS, DELETED_MAX_ENTRIES } from "./time";
import type {
  Blocked,
  CaptureContext,
  CaptureKind,
  DeletedEntry,
  DeletedReason,
  LocalItem,
  QueueCounts,
  RejectReason,
  TranscribeFailure,
} from "./types";

type Chunk = { itemId: string; seq: number; data: Blob | ArrayBuffer; mime: string };

// ---------------------------------------------------------------- 通知

const listeners = new Set<() => void>();
let channel: BroadcastChannel | null = null;

function broadcastChannel(): BroadcastChannel | null {
  if (channel || typeof BroadcastChannel === "undefined") return channel;
  channel = new BroadcastChannel("ea-device");
  channel.onmessage = () => listeners.forEach((listener) => listener());
  return channel;
}

/** 本机内容有变化时调用 `listener`（本页和别的标签页的写入都算）。返回取消订阅的函数。 */
export function subscribe(listener: () => void): () => void {
  broadcastChannel();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 写入完成后通知。也给同步引擎用（“正在上传”只在内存里，变化时同样要刷新）。 */
export function notifyChanged(): void {
  listeners.forEach((listener) => listener());
  try {
    broadcastChannel()?.postMessage("changed");
  } catch {
    // 通道已关闭：别的标签页下次读取时自然拿到最新数据。
  }
}

async function write<T>(
  stores: ("items" | "chunks" | "deleted" | "meta")[],
  work: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const result = await transaction(stores, "readwrite", work);
  notifyChanged();
  return result;
}

// ---------------------------------------------------------------- 新建

function newItem(
  context: CaptureContext,
  kind: CaptureKind,
  values: Partial<LocalItem>,
  now: number,
): LocalItem {
  return {
    id: crypto.randomUUID(),
    ownerUserId: context.ownerUserId,
    teamId: context.teamId,
    teamName: context.teamName,
    membershipEpoch: context.membershipEpoch,
    exhibitionId: context.exhibitionId,
    exhibitionTimeZone: context.exhibitionTimeZone,
    target: context.target,
    captureKind: kind,
    captureGroupId: context.captureGroupId ?? null,
    firstSavedAt: new Date(now).toISOString(),
    text: null,
    durationMs: null,
    mime: null,
    chunkCount: 0,
    state: "saved",
    transcribeFailure: null,
    blocked: null,
    rejectReason: null,
    maybeSent: false,
    attempts: 0,
    lastFailure: null,
    expiry: null,
    ...values,
  };
}

/** 打字记录：一个事务写好，`oncomplete` 之后才算“已存到手机”。 */
export async function saveText(
  context: CaptureContext,
  text: string,
  now: number = Date.now(),
): Promise<LocalItem> {
  const item = newItem(context, "text", { text }, now);
  await write(["items"], (tx) => {
    tx.objectStore("items").add(item);
  });
  void requestPersistence();
  return item;
}

/** 停止时一次写入（WebKit，架构师 Q3）：元数据和录音在同一个事务里写。 */
export async function saveRecording(
  context: CaptureContext,
  blob: Blob,
  durationMs: number,
  now: number = Date.now(),
): Promise<LocalItem> {
  const item = newItem(
    context,
    "voice",
    { durationMs, mime: blob.type || "audio/webm", chunkCount: 1 },
    now,
  );
  const data = await storable(blob);
  await write(["items", "chunks"], (tx) => {
    tx.objectStore("items").add(item);
    tx.objectStore("chunks").add({ itemId: item.id, seq: 0, data, mime: item.mime } as Chunk);
  });
  void requestPersistence();
  return item;
}

/**
 * 存下一张名片照片（EA-09）：和录音同样的一条内容 + 一块二进制。
 * 新客户的名片总是带一个组编号：之后从 06-02 说的或打的那一条用同一个编号，核对时算同一位客户。
 * 补充给已有客户的不需要：归属已经定了。
 */
export async function saveCard(
  context: CaptureContext,
  photo: Blob,
  now: number = Date.now(),
): Promise<LocalItem> {
  const item = newItem(
    context,
    "card",
    {
      mime: photo.type,
      chunkCount: 1,
      captureGroupId: context.target.kind === "inbox" ? crypto.randomUUID() : null,
    },
    now,
  );
  await putPhoto(item, photo, null);
  void requestPersistence();
  return item;
}

/**
 * “重拍”：新照片代替旧的，同一个事务里删掉旧的。同一组、同一个目标、首次保存时间不变（到期时间不因为
 * 重拍而推后）；编号换新的——旧编号可能正在识别或已经提交，不能让两张照片共用一张回执。
 * 旧的刚好在这时识别出文字（或已经传上去）：旧的不动，新照片照样存下，同一组里多一条，不丢内容。
 */
export async function replaceCard(old: LocalItem, photo: Blob): Promise<LocalItem> {
  const item: LocalItem = {
    ...replacement(old),
    captureKind: "card",
    text: null,
    mime: photo.type,
    chunkCount: 1,
  };
  await putPhoto(item, photo, old.id);
  return item;
}

/** 代替旧内容的那一条：新编号，上传状态从头开始，其余照抄（内容本身由调用方填）。 */
function replacement(old: LocalItem): LocalItem {
  return {
    ...old,
    id: crypto.randomUUID(),
    state: "saved",
    transcribeFailure: null,
    rejectReason: null,
    maybeSent: false,
    attempts: 0,
    lastFailure: null,
    expiry: null,
  };
}

/** 删掉被代替的那一条和它的录音或照片；已经有文字，或已经不在手机上的，不动。 */
async function dropReplaced(tx: IDBTransaction, oldId: string): Promise<void> {
  const items = tx.objectStore("items");
  const old = (await requestResult(items.get(oldId))) as LocalItem | undefined;
  if (!old || old.text !== null) return;
  items.delete(oldId);
  deleteChunks(tx, oldId);
}

async function putPhoto(item: LocalItem, photo: Blob, oldId: string | null): Promise<void> {
  const data = await storable(photo);
  await write(["items", "chunks"], async (tx) => {
    if (oldId) await dropReplaced(tx, oldId);
    tx.objectStore("items").add(item);
    tx.objectStore("chunks").add({ itemId: item.id, seq: 0, data, mime: item.mime } as Chunk);
  });
}

/**
 * 整段录音一次写入，同一个事务里去掉写了一半的草稿（边录边写中途写入失败后的“再存一次”，
 * Designer PR #49 第 1 处）。原子：要么新内容写进去、半截草稿去掉，要么都不变，不会出现两条。
 * `firstSavedAt`：录音开始的时刻（草稿第一次写入的时刻，没写进去过就是开始录音的时刻）。
 */
export async function replaceRecording(
  context: CaptureContext,
  draftId: string | null,
  blob: Blob,
  durationMs: number,
  firstSavedAt: number,
): Promise<LocalItem> {
  const item = newItem(
    context,
    "voice",
    { durationMs, mime: blob.type || "audio/webm", chunkCount: 1 },
    firstSavedAt,
  );
  const data = await storable(blob);
  await write(["items", "chunks"], (tx) => {
    if (draftId) {
      tx.objectStore("items").delete(draftId);
      deleteChunks(tx, draftId);
    }
    tx.objectStore("items").add(item);
    tx.objectStore("chunks").add({ itemId: item.id, seq: 0, data, mime: item.mime } as Chunk);
  });
  void requestPersistence();
  return item;
}

/** 边录边写（Chromium）：第一块写入时建 `recording` 状态的草稿；`first_saved_at` 就是这一刻。 */
export async function startRecording(
  context: CaptureContext,
  firstChunk: Blob,
  mime: string,
  now: number = Date.now(),
): Promise<LocalItem> {
  const item = newItem(context, "voice", { state: "recording", mime, chunkCount: 1 }, now);
  const data = await storable(firstChunk);
  await write(["items", "chunks"], (tx) => {
    tx.objectStore("items").add(item);
    tx.objectStore("chunks").add({ itemId: item.id, seq: 0, data, mime } as Chunk);
  });
  return item;
}

/** 追加一块（每块一条记录），并更新时长。 */
export async function appendChunk(
  itemId: string,
  seq: number,
  chunk: Blob,
  durationMs: number,
): Promise<void> {
  const data = await storable(chunk);
  await transaction(["items", "chunks"], "readwrite", async (tx) => {
    const item = (await requestResult(tx.objectStore("items").get(itemId))) as
      LocalItem | undefined;
    if (!item) return;
    tx.objectStore("chunks").put({ itemId, seq, data, mime: item.mime ?? "" } as Chunk);
    tx.objectStore("items").put({
      ...item,
      chunkCount: Math.max(item.chunkCount, seq + 1),
      durationMs,
    });
  });
}

/** 边录边写的录音“说完了”（或被打断、下次打开时发现）：转成正式内容。 */
export async function finishRecording(
  itemId: string,
  durationMs?: number,
): Promise<LocalItem | null> {
  const finished = await write(["items"], async (tx) => {
    const store = tx.objectStore("items");
    const item = (await requestResult(store.get(itemId))) as LocalItem | undefined;
    if (!item) return null;
    const next: LocalItem = {
      ...item,
      state: item.state === "recording" ? "saved" : item.state,
      durationMs: durationMs ?? item.durationMs,
    };
    store.put(next);
    return next;
  });
  if (finished) void requestPersistence();
  return finished;
}

/**
 * 某些浏览器读不回 IndexedDB 里的 Blob（A3）：先试 Blob，结构化克隆失败的环境由调用方传 ArrayBuffer。
 * 这里统一存 ArrayBuffer：所有浏览器都能存，读回时再拼成 Blob。代价是写入前多复制一次（录音几 MB，可以接受）。
 */
async function storable(blob: Blob): Promise<ArrayBuffer> {
  return blob.arrayBuffer();
}

// ---------------------------------------------------------------- 读取

export async function getItem(itemId: string): Promise<LocalItem | null> {
  const item = await transaction(["items"], "readonly", (tx) =>
    requestResult(tx.objectStore("items").get(itemId)),
  );
  return (item as LocalItem | undefined) ?? null;
}

/** 这个账号在这台手机上的全部内容，按首次保存时间从早到晚。 */
export async function listItems(ownerUserId: string): Promise<LocalItem[]> {
  const items = await transaction(["items"], "readonly", (tx) =>
    getAllByIndex<LocalItem>(tx, "items", "by_owner", ownerUserId),
  );
  return items.sort((a, b) => a.firstSavedAt.localeCompare(b.firstSavedAt));
}

/** 这台手机上所有账号的内容（到期检查不看当前是谁登录，ea08d 第 9 点）。 */
export async function listAllItems(): Promise<LocalItem[]> {
  const items = (await transaction(["items"], "readonly", (tx) =>
    requestResult(tx.objectStore("items").getAll()),
  )) as LocalItem[];
  return items.sort((a, b) => a.firstSavedAt.localeCompare(b.firstSavedAt));
}

/**
 * 读回录音或名片照片（按块拼成一个 Blob）。缺块、读不出或大小为 0 时返回 null：调用方按“录音读不出”处理
 * （提案 §2.4，Designer Q7）。
 */
export async function readAudio(item: LocalItem): Promise<Blob | null> {
  const chunks = await transaction(["chunks"], "readonly", (tx) =>
    getAllByIndex<Chunk>(tx, "chunks", "by_item", item.id),
  ).catch(() => null);
  if (!chunks || chunks.length < item.chunkCount || item.chunkCount === 0) return null;
  const ordered = chunks.sort((a, b) => a.seq - b.seq);
  const blob = new Blob(
    ordered.map((chunk) => chunk.data),
    { type: item.mime ?? ordered[0]?.mime ?? "" },
  );
  return blob.size > 0 ? blob : null;
}

export function countsOf(items: LocalItem[], uploading: boolean): QueueCounts {
  let pending = 0;
  let rejected = 0;
  let blocked = 0;
  for (const item of items) {
    if (item.blocked) blocked += 1;
    else if (item.state === "rejected") rejected += 1;
    else pending += 1;
  }
  return { pending, rejected, blocked, uploading };
}

// ---------------------------------------------------------------- 修改

async function update(
  itemId: string,
  change: (item: LocalItem) => LocalItem,
): Promise<LocalItem | null> {
  return write(["items"], async (tx) => {
    const store = tx.objectStore("items");
    const item = (await requestResult(store.get(itemId))) as LocalItem | undefined;
    if (!item) return null;
    const next = change(item);
    store.put(next);
    return next;
  });
}

function deleteChunks(tx: IDBTransaction, itemId: string): void {
  tx.objectStore("chunks").delete(
    IDBKeyRange.bound([itemId, 0], [itemId, Number.MAX_SAFE_INTEGER]),
  );
}

/**
 * 转写或识别成功、得到非空文字：**同一个事务里**写回文字、删掉录音或照片（架构师 2026-12-23，PO D11）。
 * 之后提交失败用存下的文字重试，不再需要录音。空文字不算成功，调用方不要走这里。
 */
export async function storeTranscript(itemId: string, text: string): Promise<LocalItem | null> {
  return write(["items", "chunks"], async (tx) => {
    const store = tx.objectStore("items");
    const item = (await requestResult(store.get(itemId))) as LocalItem | undefined;
    if (!item) return null;
    const next: LocalItem = {
      ...item,
      text,
      chunkCount: 0,
      state: "saved",
      transcribeFailure: null,
    };
    store.put(next);
    deleteChunks(tx, itemId);
    return next;
  });
}

/** 转写明确失败或没认出文字：录音保留，等用户“重新转写”或“改为打字”。 */
export function markTranscribeFailed(itemId: string, reason: TranscribeFailure) {
  return update(itemId, (item) => ({
    ...item,
    state: "transcribe_failed",
    transcribeFailure: reason,
  }));
}

/**
 * “重新转写”：回到待上传，下一轮同步重新转写。`transcribeFailure` 留着原来的原因（`state` 不是
 * transcribe_failed 时界面不看它）：服务器回 429 时 `restoreFailedRetries` 靠它回到原来的失败状态。
 */
export function retryTranscription(itemId: string) {
  return update(itemId, (item) => ({
    ...item,
    state: "saved",
    attempts: 0,
  }));
}

/**
 * 服务器限流（429）时：用户点了“重新转写”、还没有过结果的录音，回到原来的“没认出文字”或“转写失败”
 * （Designer 的 429 条件：文字和按钮不变）。已经转写出文字的、第一次转写的不动，照常等下一轮。
 */
export async function restoreFailedRetries(ownerUserId: string): Promise<void> {
  for (const { id } of await listItems(ownerUserId)) {
    await update(id, (item) =>
      item.state === "saved" && item.transcribeFailure && item.text === null && item.attempts === 0
        ? { ...item, state: "transcribe_failed" }
        : item,
    );
  }
}

/**
 * “改为打字”：和直接打字一样存成新的一条（新编号，首次保存时间是存下的这一刻，7 天和 30 天重新算，
 * PO 2027-01-01），同一个事务里删掉被代替的录音或照片；写入失败时两样都不变。
 * 打字页开着时旧的可能还在自己再试：已经转写出文字、已经传上去或已经删掉的，就不动它，打的字照样存下——
 * 可能多一条，不丢用户打的字（EA-M1A-03）。`context` 由 `queue.replaceWithText` 给，页面不直接调用这里。
 */
export async function replaceWithText(
  oldId: string,
  context: CaptureContext,
  text: string,
  now: number = Date.now(),
): Promise<LocalItem> {
  const item = newItem(context, "text", { text }, now);
  await write(["items", "chunks"], async (tx) => {
    await dropReplaced(tx, oldId);
    tx.objectStore("items").add(item);
  });
  return item;
}

export function setMaybeSent(itemId: string, maybeSent: boolean) {
  return update(itemId, (item) => ({ ...item, maybeSent }));
}

export function markBlocked(itemId: string, blocked: Blocked) {
  return update(itemId, (item) =>
    item.blocked ? item : { ...item, blocked, maybeSent: false, expiry: null },
  );
}

export function markRejected(itemId: string, reason: RejectReason, code: string, message?: string) {
  return update(itemId, (item) => ({
    ...item,
    state: "rejected",
    rejectReason: reason,
    maybeSent: false,
    lastFailure: { at: new Date().toISOString(), code, message },
  }));
}

/** 暂时失败（没有回应、超时、5xx、转写服务暂时不可用）：次数加一，下一轮再试。 */
export function markAttemptFailed(itemId: string, code: string) {
  return update(itemId, (item) => ({
    ...item,
    attempts: item.attempts + 1,
    lastFailure: { at: new Date().toISOString(), code },
  }));
}

export function setExpiryWaiting(itemId: string) {
  return update(itemId, (item) => ({ ...item, expiry: "waiting" }));
}

/** 上传成功（201 或查到回执）：元数据和录音一起删掉。 */
export async function removeUploaded(itemId: string): Promise<void> {
  await write(["items", "chunks"], (tx) => {
    tx.objectStore("items").delete(itemId);
    deleteChunks(tx, itemId);
  });
}

// ---------------------------------------------------------------- 删除和已删除清单

function deletedEntry(item: LocalItem, reason: DeletedReason, now: number): DeletedEntry {
  return {
    itemId: item.id,
    ownerUserId: item.ownerUserId,
    leadName: item.target.kind === "lead" ? item.target.leadName : null,
    capturedAt: item.firstSavedAt,
    exhibitionTimeZone: item.exhibitionTimeZone,
    captureKind: item.captureKind,
    deletedAt: new Date(now).toISOString(),
    reason,
    notified: false,
  };
}

/**
 * 自动删除（到期、30 天、录音读不出）：同一事务删内容、写进所属账号的已删除清单、裁剪清单。
 * 已删除清单里没有录音（只记名称、时间、类型）。
 */
export async function deleteToList(
  itemId: string,
  reason: DeletedReason,
  now: number = Date.now(),
): Promise<boolean> {
  return write(["items", "chunks", "deleted"], async (tx) => {
    const item = (await requestResult(tx.objectStore("items").get(itemId))) as
      LocalItem | undefined;
    if (!item) return false;
    tx.objectStore("items").delete(itemId);
    deleteChunks(tx, itemId);
    tx.objectStore("deleted").put(deletedEntry(item, reason, now));
    await trimDeleted(tx, item.ownerUserId, now);
    return true;
  });
}

/** 清单上限：先去掉 90 天以前的，再按删除时间只留最新 200 条（验收 16）。 */
async function trimDeleted(tx: IDBTransaction, ownerUserId: string, now: number): Promise<void> {
  const entries = await getAllByIndex<DeletedEntry>(tx, "deleted", "by_owner", ownerUserId);
  const store = tx.objectStore("deleted");
  const kept = entries
    .filter((entry) => {
      const old = now - Date.parse(entry.deletedAt) > DELETED_MAX_AGE_MS;
      if (old) store.delete(entry.itemId);
      return !old;
    })
    .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
  for (const entry of kept.slice(DELETED_MAX_ENTRIES)) store.delete(entry.itemId);
}

/** 这个账号的已删除清单（读的时候也裁剪一次），按删除时间从新到旧。 */
export async function listDeleted(
  ownerUserId: string,
  now: number = Date.now(),
): Promise<DeletedEntry[]> {
  const entries = await transaction(["deleted"], "readwrite", async (tx) => {
    await trimDeleted(tx, ownerUserId, now);
    return getAllByIndex<DeletedEntry>(tx, "deleted", "by_owner", ownerUserId);
  });
  return entries.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

/** 删除后告知看过了：只出现一次。 */
export async function markNotified(itemIds: string[]): Promise<void> {
  await write(["deleted"], async (tx) => {
    const store = tx.objectStore("deleted");
    for (const id of itemIds) {
      const entry = (await requestResult(store.get(id))) as DeletedEntry | undefined;
      if (entry) store.put({ ...entry, notified: true });
    }
  });
}

/**
 * 用户主动放弃（ea08b 第 2 点；调用前同步已停、没有请求在路上，由 `discardLocal` 保证）：
 * 只删，不写已删除清单。返回删掉的条数和剩下的条数（删不干净时 remaining > 0）。
 */
export async function deleteItems(
  ownerUserId: string,
  filter: (item: LocalItem) => boolean,
): Promise<{ deleted: number; remaining: number }> {
  const deleted = await write(["items", "chunks"], async (tx) => {
    const items = await getAllByIndex<LocalItem>(tx, "items", "by_owner", ownerUserId);
    const chosen = items.filter(filter);
    for (const item of chosen) {
      tx.objectStore("items").delete(item.id);
      deleteChunks(tx, item.id);
    }
    return chosen.length;
  });
  const remaining = (await listItems(ownerUserId)).filter(filter).length;
  return { deleted, remaining };
}

/** 主动退出登录时：清掉这个账号的已删除清单和提醒标记（被动退出不调用，验收 13）。 */
export async function clearAccountRecords(ownerUserId: string): Promise<void> {
  await write(["deleted", "meta"], async (tx) => {
    const entries = await getAllByIndex<DeletedEntry>(tx, "deleted", "by_owner", ownerUserId);
    for (const entry of entries) tx.objectStore("deleted").delete(entry.itemId);
    const meta = tx.objectStore("meta");
    for (const key of accountMetaKeys(ownerUserId)) meta.delete(key);
  });
}

// ---------------------------------------------------------------- meta

/** 按账号记在手机上的标记。退出登录时一起清掉的只有这些。 */
export function accountMetaKeys(ownerUserId: string): string[] {
  return [`reminder_day:${ownerUserId}`];
}

export async function getMeta<T>(key: string): Promise<T | null> {
  const row = (await transaction(["meta"], "readonly", (tx) =>
    requestResult(tx.objectStore("meta").get(key)),
  )) as { key: string; value: T } | undefined;
  return row ? row.value : null;
}

/** 一个事务删掉几个手机上的小数据（不存在的键直接跳过）。 */
export async function deleteMeta(keys: string[]): Promise<void> {
  await transaction(["meta"], "readwrite", (tx) => {
    for (const key of keys) tx.objectStore("meta").delete(key);
  });
}

export async function setMeta<T>(key: string, value: T): Promise<void> {
  await transaction(["meta"], "readwrite", (tx) => {
    tx.objectStore("meta").put({ key, value });
  });
}

/**
 * 改已经存着的一份：同一个事务里读出来、改、写回去。分成两次的话，中间别处写的会被旧的盖掉。
 * 没有存着的就什么都不做：退出登录会删掉它，晚到的结果不能再写回去。要在没有时新存一份，给 `missing`。
 */
export async function updateMeta<T>(
  key: string,
  change: (value: T) => T,
  missing?: T,
): Promise<void> {
  await transaction(["meta"], "readwrite", async (tx) => {
    const meta = tx.objectStore("meta");
    const row = (await requestResult(meta.get(key))) as { key: string; value: T } | undefined;
    const value = row ? change(row.value) : missing;
    if (value !== undefined) meta.put({ key, value });
  });
}

/**
 * IndexedDB 的最小 Promise 封装（技术提案 §2.2）。不引入封装库：只需要打开库、按事务读写四个 store。
 *
 * 库 `ea-device`，版本 1，四个 store：
 * - `items`：本机内容的元数据（`LocalItem`），主键 `id`，索引 `by_owner`；
 * - `chunks`：录音或照片的二进制，**每块一条记录**，主键 `[itemId, seq]`，索引 `by_item`
 *   （架构师 Q3：不要每秒重写一个越来越大的 Blob）；
 * - `deleted`：已删除的内容清单，主键 `itemId`，索引 `by_owner`；
 * - `meta`：小的键值（提醒标记、最后登录的账号、看过的数据去向说明、持久化结果）。
 *
 * 关键规则（.NET 类比的差异）：IndexedDB 事务在“没有待处理的请求”时自动提交，事务里不能 `await`
 * 别的异步操作（比如 fetch），否则事务先提交掉。所以 `transaction()` 的回调只发请求、不等网络；
 * 网络请求一律放在事务外，拿到结果再开新事务写库。
 *
 * 失败语义：配额、无痕模式等写入失败时 `transaction()` 以事务的错误拒绝（页面显示 08-05 阻断面板）；
 * 事务要么全写进去，要么全不写。
 */

export const DB_NAME = "ea-device";
export const DB_VERSION = 1;

export type StoreName = "items" | "chunks" | "deleted" | "meta";

let opening: Promise<IDBDatabase> | null = null;

function upgrade(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains("items")) {
    const items = db.createObjectStore("items", { keyPath: "id" });
    items.createIndex("by_owner", "ownerUserId");
  }
  if (!db.objectStoreNames.contains("chunks")) {
    const chunks = db.createObjectStore("chunks", { keyPath: ["itemId", "seq"] });
    chunks.createIndex("by_item", "itemId");
  }
  if (!db.objectStoreNames.contains("deleted")) {
    const deleted = db.createObjectStore("deleted", { keyPath: "itemId" });
    deleted.createIndex("by_owner", "ownerUserId");
  }
  if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
}

/** 打开（必要时建好）数据库。同一页面只打开一次。 */
export function openDatabase(): Promise<IDBDatabase> {
  if (!opening) {
    opening = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => upgrade(request.result);
      request.onsuccess = () => {
        const db = request.result;
        // 别的标签页升级版本时先关掉自己，下次再打开。
        db.onversionchange = () => {
          db.close();
          opening = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
      request.onblocked = () => reject(new Error("IndexedDB open blocked"));
    }).catch((error: unknown) => {
      opening = null;
      throw error;
    });
  }
  return opening;
}

/** 测试用：关掉并忘记已打开的库（配合 fake-indexeddb 每个用例换一个新库）。 */
export async function resetDatabaseForTests(): Promise<void> {
  if (opening) {
    const db = await opening.catch(() => null);
    db?.close();
  }
  opening = null;
}

/** 把一个 IDBRequest 包成 Promise（只能在事务还活着时 await 它的结果来发下一个请求）。 */
export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/**
 * 在一个事务里执行 `work`，事务提交（`complete`）后才 resolve `work` 的返回值。
 *
 * `work` 可以 await 本事务里的 `requestResult(...)`（IDB 请求的回调在事务还活着时触发），
 * 但不能 await 任何别的东西。
 */
export async function transaction<T>(
  stores: StoreName[],
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction) => Promise<T> | T,
): Promise<T> {
  const db = await openDatabase();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result: T;
    let failed: unknown = null;
    tx.oncomplete = () => (failed ? reject(failed) : resolve(result));
    tx.onerror = () => reject(tx.error ?? failed ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? failed ?? new Error("IndexedDB transaction aborted"));
    Promise.resolve()
      .then(() => work(tx))
      .then(
        (value) => {
          result = value;
        },
        (error: unknown) => {
          failed = error;
          try {
            tx.abort();
          } catch {
            // 事务已经结束（例如已经报错）：交给 onerror/onabort。
          }
        },
      );
  });
}

/** 读一个 store 里按索引匹配的全部记录。 */
export function getAllByIndex<T>(
  tx: IDBTransaction,
  store: StoreName,
  index: string,
  key: IDBValidKey,
): Promise<T[]> {
  return requestResult(tx.objectStore(store).index(index).getAll(key)) as Promise<T[]>;
}

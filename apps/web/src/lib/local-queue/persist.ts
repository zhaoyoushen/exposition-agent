/**
 * 持久存储（技术提案 §2.3）：第一次成功存下内容后，请浏览器不要在空间紧张时回收这台手机上的数据。
 *
 * 结果记在 `meta` 的 `persist_result`（true / false），整台手机一份，有了就不再申请。调用方不等它：浏览器
 * 可能很久才回答，不能拖住“已存到手机”。出错或没有这个接口都算没给；界面不提示（Q9）。
 *
 * .NET 类比：像不 await 的 `Task`（fire-and-forget），所以自己吞掉全部异常，不留未处理的拒绝。
 */
import { requestResult, transaction } from "./db";

const PERSIST_RESULT_KEY = "persist_result";

/** 这次打开页面已经处理过：浏览器一直不回答时，不要每存一条就再申请一次。 */
let asked = false;

export async function requestPersistence(): Promise<void> {
  if (asked) return;
  asked = true;
  try {
    const known = await transaction(["meta"], "readonly", (tx) =>
      requestResult(tx.objectStore("meta").get(PERSIST_RESULT_KEY)),
    );
    if (known) return;
    const value = await askBrowser();
    await transaction(["meta"], "readwrite", (tx) => {
      tx.objectStore("meta").put({ key: PERSIST_RESULT_KEY, value });
    });
  } catch {
    // 手机上的库读写失败：内容已经存好，下次打开页面再申请。
  }
}

async function askBrowser(): Promise<boolean> {
  try {
    return (await navigator.storage.persist()) === true;
  } catch {
    return false;
  }
}

/**
 * “首页三个数字和‘待处理’角标可能变了”的页内通知（EA-FIX-01）。
 *
 * 谁改了数据谁调用 `countsChanged`；读取只在一处（`use-exhibition-counts.ts`，外壳装一次）。
 * 这样核对页、确认页、删除面板不用依赖外壳的上下文，也不会各自去读一遍数字。
 *
 * .NET 类比：一个静态的 `event Action<CountsChange>`；同样要记得取消订阅，否则卸载后还会被回调。
 */

/**
 * - `now`：用户刚做完一步（提交核对、确认、删除），马上读；
 * - `queue`：这台手机上的内容变了（传上去了、变成或不再是“需要重试”），连续几条合并成一次读；
 * - `opened`：打开了记录首页，正在读就不再读。
 */
export type CountsChange = "now" | "queue" | "opened";

const listeners = new Set<(change: CountsChange) => void>();

export function countsChanged(change: CountsChange): void {
  listeners.forEach((listener) => listener(change));
}

/** 返回取消订阅的函数。 */
export function onCountsChanged(listener: (change: CountsChange) => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

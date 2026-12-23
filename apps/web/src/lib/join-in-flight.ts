/**
 * 正在路上的“加入团队”请求（D4，EA-20 第 12 条；架构师 2026-12-23 批准的做法和四个条件）。
 *
 * 场景：点了加入团队 A，请求还没回来，同一个标签页又打开了团队 B 的邀请链接（只改 # 片段，页面不重载）。
 * B 的页面要先等 A 有结果，告诉用户 A 的结果（加入了 / 没加入 / 不确定），再显示 B 自己的状态；
 * 任何情况下都不经点击加入 B。
 *
 * 为什么放在模块变量里：同一个标签页里 /join 换令牌时页面组件不重新挂载，模块变量一直在；
 * 别的标签页看不到它——M1 不处理跨标签页（架构师同意）。.NET 类比：像进程内的一个静态
 * `Task<T>` 字段，别的代码可以 `await` 同一个任务拿结果；区别是这里一个标签页就是一个“进程”。
 *
 * 架构师的四个条件：
 * 1. A 结果不明确（没有回应、超时、5xx）时先重新核对；核对也失败 → “不确定”，绝不说成“没加入”。
 *    （结论由 JoinPage 算好再交给 `settle`，这里只保存。）
 * 2. 记录属于发起加入的账号：读取时核对账号；退出登录、换账号时清掉（`forgetJoins`），
 *    A 的结果不会显示给同一标签页里的另一个账号。
 * 3. 请求一结束就删掉记录；记录里**不存邀请令牌**（令牌仍只在内存和本标签页 sessionStorage 里），
 *    只有账号、团队名和结果。
 * 4. 不自动接受：B 在 A 有结果之后显示确认页或拒绝页，等用户点。
 */

/** A 的结论。`reason`：被拒绝时服务器给的原因（第二句）；“只是没加入成功”时没有。 */
export type JoinResult =
  | { kind: "joined"; teamName: string }
  | { kind: "not_joined"; teamName: string; reason?: string }
  | { kind: "unknown"; teamName: string };

type Entry = { userId: string; result: Promise<JoinResult> };

let current: Entry | null = null;

/**
 * 登记一次加入请求，返回结束时调用的 `settle`：交出结论并立即删掉记录（条件 3）。
 * 同一时刻只会有一个（加入请求在路上时“加入”按钮不可用，第 9 条）。
 */
export function startJoin(userId: string): (result: JoinResult) => void {
  let resolve: (result: JoinResult) => void = () => {};
  const entry: Entry = { userId, result: new Promise((r) => (resolve = r)) };
  current = entry;
  return (result) => {
    if (current === entry) current = null;
    resolve(result);
  };
}

/** 这个账号有没有正在路上的加入；有就返回它的结果（Promise），否则 null（条件 2：别的账号拿不到）。 */
export function pendingJoin(userId: string): Promise<JoinResult> | null {
  return current && current.userId === userId ? current.result : null;
}

/** 退出登录或换账号：丢掉记录（条件 2）。等着它的页面拿不到结果，只显示自己的状态。 */
export function forgetJoins(): void {
  current = null;
}

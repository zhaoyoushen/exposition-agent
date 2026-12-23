/**
 * 从邀请页注册、需要去邮箱确认时，刚填的邮箱和密码的“只在内存的持有处”（EA-03b 第 21–27 条）。
 *
 * 为什么放在模块变量里：注册页提交后用应用内导航（不重载）跳到 /join，模块变量还在；
 * 页面一刷新、标签页被系统回收，模块重新加载，变量就没了——这正是要求的行为：
 * 邮箱和密码不能写进 sessionStorage、localStorage、Cookie、地址栏或日志（第 22、26 条），
 * 刷新后用户改用普通登录。.NET 类比：像一个进程内的 static 字段，进程（页面）重启即清空；
 * 区别是浏览器里“进程”就是这一次页面加载。
 *
 * 清除时机（第 26 条）：登录成功、发现已登录（含别的标签页登录）、点“重新注册”、
 * 离开加入流程（路由离开 /join 时、新页面绘制之前，见 components/signup-route-guard.tsx）、“换一个账号”。订阅接口给 useSyncExternalStore 用，持有处变化时页面跟着重画。
 */
export type PendingSignup = { email: string; password: string };

let held: PendingSignup | null = null;
// “邮箱填错了，重新注册”：只把邮箱带回注册表单预填，不带密码（第 25 条）。
let prefillEmail: string | null = null;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

export function holdSignup(value: PendingSignup): void {
  held = value;
  notify();
}

export function peekSignup(): PendingSignup | null {
  return held;
}

export function clearSignup(): void {
  if (held === null) return;
  held = null;
  notify();
}

export function subscribeSignup(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setPrefillEmail(email: string): void {
  prefillEmail = email;
}

/** 取出并清掉预填邮箱：只用一次。 */
export function takePrefillEmail(): string | null {
  const value = prefillEmail;
  prefillEmail = null;
  return value;
}

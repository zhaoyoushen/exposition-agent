/**
 * 从邀请页注册、需要去邮箱确认时，刚填的邮箱和密码的“只在内存的持有处”（EA-03b 第 21–27 条）。
 * EA-SEC-06 起在 /join 上输入邮件里的验证码；密码留到验证通过后设一次（见 components/auth/code-step.tsx）。
 *
 * 为什么放在模块变量里：注册页提交后用应用内导航（不重载）跳到 /join，模块变量还在；
 * 页面一刷新、标签页被系统回收，模块重新加载，变量就没了——这正是要求的行为：
 * 邮箱和密码不能写进 sessionStorage、localStorage、Cookie、地址栏或日志（第 22、26 条），
 * 刷新后用户改用普通登录。.NET 类比：像一个进程内的 static 字段，进程（页面）重启即清空；
 * 区别是浏览器里“进程”就是这一次页面加载。
 *
 * 清除时机（第 26 条）：登录成功、发现已登录（含别的标签页登录）、点“邮箱填错了，改一下”、
 * 离开加入流程（路由离开 /join 时、新页面绘制之前，见 components/signup-route-guard.tsx）、“换一个账号”。订阅接口给 useSyncExternalStore 用，持有处变化时页面跟着重画。
 */
export type PendingSignup = {
  email: string;
  password: string;
  /** 60 秒内给这个邮箱发过，这次没有再发（验证码页显示“刚发过一封”）。 */
  recent?: boolean;
  /** 验证码已经提交、密码还没处理完：这时出现的登录状态是自己造成的，/join 先不进入核对。 */
  finishing?: boolean;
};

let held: PendingSignup | null = null;
// “邮箱填错了，改一下”把邮箱带回注册表单，登录页把邮箱带到“找回密码”。都不带密码（第 25 条）。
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

export function setSignupFinishing(finishing: boolean): void {
  if (held === null) return;
  held = { ...held, finishing };
  notify();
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

import { test as base, type BrowserContext } from "@playwright/test";

/*
 * 除 onboarding.spec.ts 以外的浏览器测试都从这里取 `test`（EA-21）。
 *
 * 为什么需要：上手引导在“这台手机上这个账号还没做过引导”时拦在记录、待处理、客户、我的前面。
 * 标记按账号记在浏览器的 IndexedDB 里（`onboarding_done:<账号>`），而每个测试都是一个全新的浏览器
 * 环境、真实栈的测试连账号都是当场注册的，所以它们全都会先看到引导。这些测试要验证的是引导之后的
 * 界面，于是在这里让每个页面都像“这台手机上已经做过引导”：页面读这个标记时直接读到“做过”。
 *
 * 做法：只改测试里的浏览器，不改应用代码——包一层 `IDBObjectStore.get`，读 `meta` 库里
 * `onboarding_done:` 开头的键时把结果换成 `{ key, value: true }`；其它读写原样进真实的 IndexedDB。
 * 引导本身（出不出、两步、标记的读写和退出时删除）由 onboarding.spec.ts 用不带这一层的 `test` 验证。
 *
 * 测试自己用 `browser.newContext()` 开的环境也要带上，所以连 `browser` 一起包。
 */
function pretendOnboardingDone() {
  const get = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
    const request = get.call(this, key);
    if (this.name === "meta" && typeof key === "string" && key.startsWith("onboarding_done:"))
      Object.defineProperty(request, "result", {
        configurable: true,
        get: () => ({ key, value: true }),
      });
    return request;
  };
}

const patched = new WeakSet<BrowserContext>();
async function patch(context: BrowserContext): Promise<BrowserContext> {
  if (!patched.has(context)) {
    patched.add(context);
    await context.addInitScript(pretendOnboardingDone);
  }
  return context;
}

export const test = base.extend<object, { onboardingDone: void }>({
  context: async ({ context }, run) => {
    await run(await patch(context));
  },
  onboardingDone: [
    async ({ browser }, run) => {
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => patch(await newContext(options));
      await run();
      browser.newContext = newContext;
    },
    { scope: "worker", auto: true },
  ],
});

export * from "@playwright/test";

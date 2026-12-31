import { expect, test as base, type BrowserContext, type Page } from "@playwright/test";

/*
 * 所有浏览器测试都从这里取 `test`，不直接用 "@playwright/test" 的（eslint 会拦）。这里做两件事：
 * 1. 拦下会打开本机程序的跳转（EA-TEST-01，见 blockExternalApps）：每个测试都有。
 * 2. 装作“已经做过上手引导”（EA-21，见 pretendOnboardingDone）：除了验证引导本身的
 *    onboarding.spec.ts，它用只带第 1 件的 `guardedTest`。
 */

/** 不会离开浏览器的网址。 */
const INTERNAL = /^(https?|blob|data|about|javascript):/;
/** 浏览器自己的页面，例如 Edge 下载时打开的下载面板；网页跳不过去，只会出现在请求记录里。 */
const BROWSER_UI = /^(edge|chrome|chrome-untrusted|chrome-extension|devtools):\/\//;

/**
 * 测试绝不能打开这台电脑上的程序：页面跳到 `mailto:` 时浏览器直接交给系统，Outlook 就真的打开了，
 * 无头模式不挡，`page.route` 也看不到（QA 2026-12-31）。所以在页面里、交给系统之前拦下：
 * - 改 `location`、点普通链接、meta 刷新、提交表单：Navigation API 的 `navigate` 事件；
 * - 开新窗口的链接和表单、`window.open`、iframe 不触发本页的 `navigate`，分别拦。
 *
 * 拦下的网址按顺序记在 `window.blockedUrls`，同时报给测试进程（页面跳走、关掉也不丢）。
 * 拦不到：服务器用 HTTP 重定向到这类网址、写在 HTML 文本里（innerHTML）的 iframe、`page.goto()`；
 * WebKit 里还有 meta 刷新（它不触发 `navigate`），那时浏览器会发出请求，`guard` 看到就让测试失败。
 */
function blockExternalApps(internalPattern: string) {
  const internal = new RegExp(internalPattern);
  const w = window as unknown as {
    blockedUrls: string[];
    __reportExternal: (url: string, stopped: boolean) => void;
    navigation?: EventTarget;
  };
  w.blockedUrls = [];
  /** 会交给系统的网址返回完整写法，其余返回 null。 */
  const external = (value: unknown): string | null => {
    try {
      const url = new URL(String(value), document.baseURI);
      return internal.test(url.href) ? null : url.href;
    } catch {
      return null; // 不是合法网址，浏览器也不会跳
    }
  };
  const record = (url: string, stopped = true) => {
    if (stopped) w.blockedUrls.push(url);
    w.__reportExternal(url, stopped);
  };
  const stop = (event: Event, url: string | null) => {
    if (!url) return;
    event.preventDefault();
    record(url, event.defaultPrevented);
  };

  w.navigation?.addEventListener("navigate", (event) =>
    stop(event, external((event as unknown as { destination: { url: string } }).destination.url)),
  );

  const stopLink = (event: Event) => {
    const link = event
      .composedPath()
      .find((node) => node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement);
    if (link) stop(event, external((link as HTMLAnchorElement).href));
  };
  window.addEventListener("click", stopLink, true);
  window.addEventListener("auxclick", stopLink, true);
  // 没放进页面的链接（`document.createElement("a").click()`）的点击到不了 window。
  const click = HTMLElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!this.isConnected) this.addEventListener("click", stopLink, { once: true });
    click.call(this);
  };

  const action = (form: HTMLFormElement, submitter?: HTMLElement | null) =>
    external(submitter?.getAttribute("formaction") ?? form.getAttribute("action") ?? "");
  window.addEventListener(
    "submit",
    (event) => stop(event, action(event.target as HTMLFormElement, event.submitter)),
    true,
  );
  const submit = HTMLFormElement.prototype.submit;
  HTMLFormElement.prototype.submit = function () {
    const url = action(this);
    if (url) record(url);
    else submit.call(this);
  };

  const open = window.open;
  window.open = (url, ...rest) => {
    const blocked = url ? external(url) : null;
    if (!blocked) return open.call(window, url, ...rest);
    record(blocked);
    return null;
  };

  const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "src")!;
  Object.defineProperty(HTMLIFrameElement.prototype, "src", {
    ...src,
    set(this: HTMLIFrameElement, value: string) {
      const url = external(value);
      if (url) record(url);
      else src.set!.call(this, value);
    },
  });
  const setAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const url =
      this instanceof HTMLIFrameElement && name.toLowerCase() === "src" ? external(value) : null;
    if (url) record(url);
    else setAttribute.call(this, name, value);
  };
}

/** 这个测试里页面报上来的、和已经被 `takeBlockedUrls` 断言过的。每个工作进程一次只跑一个测试。 */
let reported: string[] = [];
let taken: string[] = [];

/**
 * 取出这个页面拦下的网址（`window.blockedUrls`），交给测试断言。
 * 没有取走的，测试结束时算失败：新测试不小心打开外部程序，不会悄悄通过。
 */
export async function takeBlockedUrls(page: Page): Promise<string[]> {
  const urls = await page.evaluate(() =>
    (window as unknown as { blockedUrls: string[] }).blockedUrls.splice(0),
  );
  taken.push(...urls);
  return urls;
}

const guarded = new WeakSet<BrowserContext>();
async function guard(context: BrowserContext): Promise<BrowserContext> {
  if (!guarded.has(context)) {
    guarded.add(context);
    await context.exposeBinding("__reportExternal", (_source, url: string, stopped: boolean) => {
      reported.push(stopped ? url : `没能拦下：${url}`);
    });
    context.on("request", (request) => {
      const url = request.url();
      if (!INTERNAL.test(url) && !BROWSER_UI.test(url)) reported.push(`没能拦下：${url}`);
    });
    await context.addInitScript(blockExternalApps, INTERNAL.source);
  }
  return context;
}

/** 等页面把最后一步里拦下的也报上来；页面卡住时最多等 1 秒。 */
async function settle(context: BrowserContext) {
  const answers = context.pages().map((page) => page.evaluate(() => 0).catch(() => 0));
  await Promise.race([Promise.all(answers), new Promise((done) => setTimeout(done, 1000))]);
}

/** 只带“不打开本机程序”这一层，给要看到真实上手引导的 onboarding.spec.ts 用。 */
export const guardedTest = base.extend<{ noExternalApps: void }, { guardNewContexts: void }>({
  context: async ({ context }, run) => {
    await run(await guard(context));
    await settle(context);
  },
  noExternalApps: [
    async ({}, run) => {
      reported = [];
      taken = [];
      await run();
      const left = [...reported];
      for (const url of taken) if (left.includes(url)) left.splice(left.indexOf(url), 1);
      expect(left, "页面想打开本机程序，已拦下；有意的话用 takeBlockedUrls 断言").toEqual([]);
    },
    { auto: true },
  ],
  // 测试自己用 `browser.newContext()` 开的环境也要带上，所以连 `browser` 一起包。
  guardNewContexts: [
    async ({ browser }, run) => {
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (options) => guard(await newContext(options));
      await run();
      browser.newContext = newContext;
    },
    { scope: "worker", auto: true },
  ],
});

/*
 * 为什么需要：上手引导在“这台手机上这个账号还没做过引导”时拦在记录、待处理、客户、我的前面。
 * 标记按账号记在浏览器的 IndexedDB 里（`onboarding_done:<账号>`），而每个测试都是一个全新的浏览器
 * 环境、真实栈的测试连账号都是当场注册的，所以它们全都会先看到引导。这些测试要验证的是引导之后的
 * 界面，于是在这里让每个页面都像“这台手机上已经做过引导”：页面读这个标记时直接读到“做过”。
 *
 * 做法：只改测试里的浏览器，不改应用代码——包一层 `IDBObjectStore.get`，读 `meta` 库里
 * `onboarding_done:` 开头的键时把结果换成 `{ key, value: true }`；其它读写原样进真实的 IndexedDB。
 * 引导本身（出不出、两步、标记的读写和退出时删除）由 onboarding.spec.ts 用不带这一层的 `guardedTest` 验证。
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

export const test = guardedTest.extend<object, { onboardingDone: void }>({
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

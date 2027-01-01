import { expect, takeBlockedUrls, test, type Page } from "./support/test";

/*
 * 先单独验证 support/test.ts 的拦截（EA-TEST-01）：测试页面不能打开这台电脑上的程序。
 * 只用编出来的 `ea-test-guard:`，系统里没有任何程序登记它；这里绝不能写真的 `mailto:`。
 * 页面是空白的替身，不连任何服务器。
 */

async function blank(page: Page) {
  await page.route("**/guard-blank", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><body>blank</body>",
    }),
  );
  await page.goto("/guard-blank");
}

const html = (markup: string) => `document.body.innerHTML = ${JSON.stringify(markup)};`;
const LINK = '<a href="ea-test-guard:x">x</a>';
const NEW_TAB = '<a href="ea-test-guard:x" target="_blank">x</a>';
const FORM = '<form method="post" action="ea-test-guard:x"><button>x</button></form>';

/** [名称, 页面里执行的代码, 再真的点一下的元素] */
const WAYS: [string, string, string?][] = [
  ["真的点链接", html(LINK), "a"],
  ["真的点开新窗口的链接", html(NEW_TAB), "a"],
  ["脚本点链接", `${html(LINK)} document.querySelector("a").click()`],
  [
    "脚本点没放进页面的链接",
    'Object.assign(document.createElement("a"), { href: "ea-test-guard:x", target: "_blank" }).click()',
  ],
  ["location.href", 'location.href = "ea-test-guard:x"'],
  ["location.assign", 'location.assign("ea-test-guard:x")'],
  ["location.replace", 'location.replace("ea-test-guard:x")'],
  ["window.open", 'window.open("ea-test-guard:x")'],
  ["window.open 到本页", 'window.open("ea-test-guard:x", "_self")'],
  [
    "iframe.src",
    'const f = document.createElement("iframe"); f.src = "ea-test-guard:x"; document.body.append(f)',
  ],
  [
    "iframe 的 src 属性",
    'const f = document.createElement("iframe"); f.setAttribute("src", "ea-test-guard:x"); document.body.append(f)',
  ],
  ["真的提交表单", html(FORM), "button"],
  ["脚本提交表单", `${html(FORM)} document.querySelector("form").submit()`],
  [
    "meta 刷新",
    'const m = document.createElement("meta"); m.httpEquiv = "refresh"; m.content = "0;url=ea-test-guard:x"; document.head.append(m)',
  ],
];

for (const [name, script, target] of WAYS)
  test(`拦下并记下：${name}`, async ({ page, context, browserName }) => {
    test.skip(
      name === "meta 刷新" && browserName === "webkit",
      "WebKit 的 meta 刷新不触发 navigate，见下面单独的一条",
    );
    await blank(page);
    const here = page.url();
    // 浏览器自己的记录，不经过页面里的拦截：拦住了，浏览器就没有收到要开的新窗口或跳转。
    const asked: string[] = [];
    if (browserName === "chromium") {
      const cdp = await context.newCDPSession(page);
      await cdp.send("Page.enable");
      cdp.on("Page.frameRequestedNavigation", ({ url }) => {
        if (url !== "about:blank") asked.push(url); // 没有地址的 iframe 会先开空白页
      });
      cdp.on("Page.windowOpen", ({ url }) => asked.push(url));
    }
    await page.evaluate(`{ ${script} }`);
    if (target) await page.locator(target).click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { blockedUrls: string[] }).blockedUrls))
      .toEqual(["ea-test-guard:x"]);
    expect(await takeBlockedUrls(page)).toEqual(["ea-test-guard:x"]);
    expect(asked).toEqual([]);
    expect(page.url()).toBe(here);
    expect(context.pages()).toHaveLength(1);
  });

test("测试自己开的环境和新标签页也拦", async ({ browser }) => {
  const context = await browser.newContext({ baseURL: "http://127.0.0.1" });
  await context.newPage();
  const page = await context.newPage();
  await blank(page);
  await page.evaluate(() => void (location.href = "ea-test-guard:x"));
  expect(await takeBlockedUrls(page)).toEqual(["ea-test-guard:x"]);
  await context.close();
});

test("http 链接、新窗口和 blob 下载不受影响", async ({ page, context }) => {
  await blank(page);
  await context.route("**/guard-other", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><body>other page</body>",
    }),
  );
  const popup = page.waitForEvent("popup");
  await page.evaluate(() => void window.open("/guard-other"));
  await expect((await popup).getByText("other page")).toBeVisible();
  const download = page.waitForEvent("download");
  await page.evaluate(() => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob(["x"]));
    link.download = "x.txt";
    link.click();
  });
  expect((await download).suggestedFilename()).toBe("x.txt");
  await page.evaluate(() => void (document.body.innerHTML = '<a href="/guard-other">去</a>'));
  await page.getByRole("link", { name: "去" }).click();
  await expect(page.getByText("other page")).toBeVisible();
  expect(await takeBlockedUrls(page)).toEqual([]);
});

// 只有“测试结束时还有没断言过的”会让它失败；test.fail 把这个失败算作符合预期。
test("拦下了但测试没有断言：这个测试算失败", async ({ page }) => {
  test.fail();
  await blank(page);
  await page.evaluate(() => void (location.href = "ea-test-guard:x"));
});

test("WebKit 的 meta 刷新拦不下，但测试会失败，不会悄悄通过", async ({ page, browserName }) => {
  test.skip(browserName !== "webkit", "Chromium 拦得下，在上面");
  test.fail();
  await blank(page);
  const request = page.waitForRequest("ea-test-guard:x");
  await page.evaluate(() => {
    const meta = document.createElement("meta");
    meta.httpEquiv = "refresh";
    meta.content = "0;url=ea-test-guard:x";
    document.head.append(meta);
  });
  await request;
});

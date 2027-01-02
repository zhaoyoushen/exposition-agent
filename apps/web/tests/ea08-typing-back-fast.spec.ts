import { expect, test, type Page } from "./support/test";
import { record } from "./support/login-stub";
import { prepare, storedItems } from "./support/write-failed";

/*
 * 打字时极快地连按两次后退，或一次退两步（长按后退选更早的一页，EA-DEVICE-06）：地址已经到了前一页，
 * 也不能让 Next 换页面，不然打字屏卸载，字就没了。用 playwright.ea08.config.ts 运行，两种浏览器都跑。
 * “手机很慢”用 Chromium 的 CPU 降速模拟。
 */
const TEXT = "Marco，要 200 把椅子";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const box = (page: Page) => page.getByLabel("记录内容");
const ask = (page: Page) => page.getByRole("dialog", { name: "放弃这段文字？" });
const tab = (page: Page, name: string) =>
  page.getByRole("navigation").getByRole("link", { name: new RegExp(`^${name}`) });
const back = (page: Page) => page.evaluate(() => history.back());

const WAYS: Record<string, (page: Page) => Promise<unknown>> = {
  "连按两次，中间不等": (page) =>
    Promise.allSettled([page.goBack({ timeout: 2000 }), page.goBack({ timeout: 2000 })]),
  同一段脚本里退两次: (page) =>
    page.evaluate(() => {
      history.back();
      history.back();
    }),
  一次退两步: (page) => page.evaluate(() => history.go(-2)),
};

/** 我的 → 客户 → 记录 → 打字记录。 */
async function open(page: Page) {
  await prepare(page, { upload: false });
  await page.goto("/me");
  for (const name of ["客户", "记录"]) {
    await tab(page, name).click();
    await expect(tab(page, name)).toHaveAttribute("aria-current", "page");
  }
  await record(page).click();
  await expect(box(page)).toBeVisible();
  await page.waitForTimeout(200);
}

/** 地址和屏幕上的页面是同一页，而且停得住。 */
async function expectPage(page: Page, path: string, name: string) {
  await expect(box(page)).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  await expect(tab(page, name)).toHaveAttribute("aria-current", "page");
  await page.waitForTimeout(500);
  await expect(page).toHaveURL(new RegExp(`${path}$`));
  await expect(tab(page, name)).toHaveAttribute("aria-current", "page");
}

for (const slow of [false, true])
  test.describe(slow ? "手机很慢" : "平常", () => {
    test.beforeEach(async ({ page }, testInfo) => {
      test.skip(slow && testInfo.project.name.startsWith("webkit"), "只有 Chromium 能降速");
      await open(page);
      if (!slow) return;
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 6 });
    });

    for (const [name, go] of Object.entries(WAYS))
      test(`有字，${name}：只问一次，字还在；继续写再后退再问；放弃后正好回到打开它的页面`, async ({
        page,
      }) => {
        await box(page).fill(TEXT);
        await go(page);
        await expect(ask(page)).toBeVisible();
        await page.waitForTimeout(800);
        await expect(page).toHaveURL(/\/record$/);
        await expect(page.locator("dialog[open]")).toHaveCount(1);
        await expect(box(page)).toHaveValue(TEXT);
        await button(page, "继续写").click();
        await expect(ask(page)).toHaveCount(0);
        await back(page);
        await expect(ask(page)).toBeVisible();
        await page.waitForTimeout(300);
        await button(page, "放弃").click();
        await expectPage(page, "/record", "记录");
        await back(page);
        await expectPage(page, "/leads", "客户");
      });

    test("没有字，一次退两步：打字屏关掉，屏幕和地址都是前一页", async ({ page }) => {
      await page.evaluate(() => history.go(-2));
      await expectPage(page, "/leads", "客户");
    });

    test("连按两次后退的同时点了“存下来”：存下；之后换页面、后退，屏幕和地址都一致", async ({
      page,
    }) => {
      await box(page).fill(TEXT);
      await button(page, "存下来").evaluate((el: HTMLElement) => {
        history.back();
        history.back();
        el.click();
      });
      await expect(box(page)).toHaveCount(0);
      await expect.poll(async () => (await storedItems(page)).map((i) => i.text)).toEqual([TEXT]);
      await page.waitForTimeout(500);
      const [path, name] =
        new URL(page.url()).pathname === "/leads" ? ["/leads", "客户"] : ["/record", "记录"];
      await expectPage(page, path, name);
      await tab(page, "待处理").click();
      await expectPage(page, "/inbox", "待处理");
      await back(page);
      await expectPage(page, path, name);
    });
  });

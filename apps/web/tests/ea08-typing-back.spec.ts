import { expect, test, type Page } from "./support/test";
import { json } from "./support/shell-stub";
import { hasLogin, installLogin, record, type as typeIn } from "./support/login-stub";
import { LEAD, leadDetail, prepare, signInAs, storedItems } from "./support/write-failed";

/*
 * 打字屏的浏览器后退（EA-DEVICE-06）：有字先问，没字直接关，和 ✕ 一样；三个入口、有网没网都一样。
 * 用 playwright.ea08.config.ts 运行，两种浏览器都跑；后端是替身，历史记录和 IndexedDB 是真的。
 * 存失败以后的后退见 ea08-typed-holder.spec.ts。真手机的返回手势和安卓键盘这里测不到。
 */
const TEXT = "Marco，要 200 把椅子";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const typing = (page: Page) => page.getByRole("dialog", { name: "打字记录" });
const box = (page: Page) => page.getByLabel("记录内容");
const ask = (page: Page) => page.getByRole("dialog", { name: "放弃这段文字？" });
/** 在页面里后退：不等“页面打开”，地址不变时 `page.goBack()` 会一直等。 */
const back = (page: Page) => page.evaluate(() => history.back());
const tab = (page: Page, name: string) =>
  page.getByRole("navigation").getByRole("link", { name: new RegExp(`^${name}`) });

type Entry = { name: string; opener: RegExp; previous: RegExp; go: (page: Page) => Promise<void> };
const ENTRIES: Entry[] = [
  {
    name: "打字记录",
    opener: /\/record$/,
    previous: /\/leads$/,
    go: async (page) => {
      await prepare(page, { upload: false });
      await page.goto("/leads");
      await tab(page, "记录").click();
      await expect(page).toHaveURL(/\/record$/);
    },
  },
  {
    name: "改为打字",
    opener: /\/inbox$/,
    previous: /\/record$/,
    go: async (page) => {
      await prepare(page, { upload: false });
      await page.goto("/record");
      await addFailedRecording(page);
      await page.reload();
      await tab(page, "待处理").click();
      await expect(page).toHaveURL(/\/inbox$/);
    },
  },
  {
    name: "打字",
    opener: new RegExp(`/leads/${LEAD}$`),
    previous: /\/record$/,
    go: async (page) => {
      await prepare(page, {
        upload: false,
        extra: (route, _method, p) => (p === `/leads/${LEAD}` ? json(route, leadDetail()) : false),
      });
      await page.goto("/record");
      await expect(record(page)).toBeVisible();
      await page.evaluate(
        (to) =>
          (
            window as unknown as { next: { router: { push(href: string): void } } }
          ).next.router.push(to),
        `/leads/${LEAD}`,
      );
      await expect(button(page, "打字")).toBeEnabled();
    },
  },
];

/** 手机上放一条没认出文字的录音：先真的存一条文字，再改成录音的样子（WebKit 上没有假麦克风）。 */
async function addFailedRecording(page: Page) {
  await record(page).click();
  await box(page).fill("占位");
  await button(page, "存下来").click();
  await expect(typing(page)).toHaveCount(0);
  await expect.poll(async () => (await storedItems(page)).length).toBe(1);
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onsuccess = () => {
          const tx = open.result.transaction("items", "readwrite");
          const items = tx.objectStore("items");
          const all = items.getAll();
          all.onsuccess = () =>
            items.put({
              ...all.result[0],
              captureKind: "voice",
              text: null,
              state: "transcribe_failed",
              failure: "no_speech",
              durationMs: 4000,
              chunkCount: 1,
            });
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
}

async function openTyping(page: Page, entry: Entry) {
  const start = entry.name === "打字记录" ? record(page) : button(page, entry.name);
  await start.click();
  await expect(typing(page)).toBeVisible();
  // 多放的那条历史记录在打开后的下一刻才放上。
  await page.waitForTimeout(100);
}

/** 打字屏关了，停在打开它的那一页；再后退一次正好是前一页。 */
async function expectAtOpener(page: Page, entry: Entry) {
  await expect(typing(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(entry.opener);
  await expect(ask(page)).toHaveCount(0);
  await back(page);
  await expect(page).toHaveURL(entry.previous);
  await expect(typing(page)).toHaveCount(0);
}

for (const entry of ENTRIES)
  for (const online of [true, false]) {
    const where = `${entry.name}，${online ? "有网" : "没网"}`;

    test(`${where}：有字后退先问；继续写后字和光标都在，再后退再问；放弃只退到打开它的页面`, async ({
      page,
    }) => {
      await entry.go(page);
      await page.context().setOffline(!online);
      await openTyping(page, entry);
      await box(page).fill(TEXT);
      await box(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 5));
      await back(page);
      await expect(ask(page)).toBeVisible();
      await button(page, "继续写").click();
      await expect(ask(page)).toHaveCount(0);
      await expect(box(page)).toBeFocused();
      await page.keyboard.type("!");
      await expect(box(page)).toHaveValue(`${TEXT.slice(0, 5)}!${TEXT.slice(5)}`);
      await back(page);
      await expect(ask(page)).toBeVisible();
      await back(page); // 面板开着再后退：还是问着，不算放弃
      await page.waitForTimeout(300);
      await expect(ask(page)).toBeVisible();
      await expect(page).toHaveURL(entry.opener);
      await page.context().setOffline(false);
      await button(page, "放弃").click();
      await expectAtOpener(page, entry);
    });

    test(`${where}：没有字后退直接关，只退到打开它的页面`, async ({ page }) => {
      await entry.go(page);
      await page.context().setOffline(!online);
      await openTyping(page, entry);
      await back(page);
      await expect(typing(page)).toHaveCount(0);
      await page.context().setOffline(false);
      await expectAtOpener(page, entry);
    });

    test(`${where}：存下以后后退不问，也不回到打字屏`, async ({ page }) => {
      await entry.go(page);
      await page.context().setOffline(!online);
      await openTyping(page, entry);
      await box(page).fill(TEXT);
      await button(page, "存下来").click();
      await expect(typing(page)).toHaveCount(0);
      await page.context().setOffline(false);
      await expectAtOpener(page, entry);
      expect((await storedItems(page)).some((item) => item.text === TEXT)).toBe(true);
    });
  }

test("隔一小会儿连按两次后退：还是问，字还在", async ({ page }) => {
  await ENTRIES[0].go(page);
  await openTyping(page, ENTRIES[0]);
  await box(page).fill(TEXT);
  await page.evaluate(async () => {
    history.back();
    await new Promise((done) => setTimeout(done, 60));
    history.back();
  });
  await page.waitForTimeout(600);
  await expect(page).toHaveURL(/\/record$/);
  await expect(ask(page)).toBeVisible();
  await expect(box(page)).toHaveValue(TEXT);
});

test("直接打开 /record，前面没有页面：后退一样先问", async ({ page }) => {
  await prepare(page, { upload: false });
  await page.goto("/record");
  await openTyping(page, ENTRIES[0]);
  await box(page).fill(TEXT);
  await back(page);
  await expect(ask(page)).toBeVisible();
  await expect(box(page)).toHaveValue(TEXT);
});

test("面板开着时换了账号：打字屏和面板马上一起没有，不拦", async ({ page }) => {
  await ENTRIES[0].go(page);
  await openTyping(page, ENTRIES[0]);
  await box(page).fill(TEXT);
  await back(page);
  await expect(ask(page)).toBeVisible();
  await signInAs(page, "7d1c0e4a-1111-4a2b-8c3d-0000000000bb");
  await expect(typing(page)).toHaveCount(0);
  await expect(ask(page)).toHaveCount(0);
  await expect(record(page)).toBeVisible();
});

test("登录被拒绝、页面还留着：后退先问，放弃以后到登录页", async ({ page }) => {
  await installLogin(page.context());
  await page.goto("/record");
  await typeIn(page, TEXT);
  await page.evaluate(() => window.dispatchEvent(new Event("auth-expired")));
  await expect.poll(() => hasLogin(page), { timeout: 10_000 }).toBe(false);
  await back(page);
  await expect(ask(page)).toBeVisible();
  await button(page, "放弃").click();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByLabel("邮箱")).toBeVisible();
});

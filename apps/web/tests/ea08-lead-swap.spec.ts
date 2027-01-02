import path from "node:path";
import { expect, test, type Page } from "./support/test";
import { json } from "./support/shell-stub";
import {
  LEAD,
  leadDetail,
  prepare,
  pushRoute,
  startRecording,
  storedItems,
} from "./support/write-failed";

/*
 * 客户页开着“补充一条”时来了新的整理结果，页面在打字屏、录音屏下面整块换掉（EA-DEVICE-07）。
 * 用 playwright.ea08.config.ts 运行，打字的两种浏览器都跑；后端是替身，轮询、历史记录和 IndexedDB 是真的。
 * 三种换法和提示条的时间由 lead-detail-swap.test.tsx 覆盖，这里看真浏览器里的光标、键盘输入和后退：
 * 换上来的核对页自己也监听后退。SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/ea-device-07/。
 */
const SHOTS = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-device-07");
const TEXT = "Marco，要 200 把椅子";
const SAVED = "已存到手机，联网后自动补充给这位客户。";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const typing = (page: Page) => page.getByRole("dialog", { name: "打字记录" });
const box = (page: Page) => page.getByLabel("记录内容");
const ask = (page: Page) => page.getByRole("dialog", { name: "放弃这段文字？" });
const back = (page: Page) => page.evaluate(() => history.back());
/** 页面换上来以后才有，打字屏开着时在它下面。 */
const review = (page: Page) =>
  page.getByRole("button", { name: "确认客户资料", includeHidden: true });

const FIELDS = { contact_name: "Marco", company: "Casa Brisa", product: "折叠椅" };
const PROCESSING = { ...leadDetail().processing, state: "processing", count: 1 };
const DRAFT = {
  id: "d0000000-0000-4000-8000-000000000071",
  revision: 1,
  base_version: 0,
  status: "pending",
  candidate_data: FIELDS,
  ai_candidate_data: FIELDS,
  included_message_ids: [],
  can_edit: true,
  can_confirm: true,
  confirmer_name: "王小雨",
  split_prompt: null,
};

/** 从记录首页打开一位整理中的客户；返回的函数让下一次轮询读到第一份整理结果。 */
async function openProcessingLead(page: Page) {
  let arrived = false;
  await prepare(page, {
    upload: false,
    extra: (route, _method, p) =>
      p === `/leads/${LEAD}`
        ? json(
            route,
            arrived ? leadDetail({ draft: DRAFT }) : leadDetail({ processing: PROCESSING }),
          )
        : Promise.resolve(false),
  });
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  await pushRoute(page, `/leads/${LEAD}`);
  await expect(button(page, "打字")).toBeEnabled();
  return async () => {
    await expect(review(page)).toHaveCount(0);
    arrived = true;
    await expect(review(page)).toHaveCount(1, { timeout: 10_000 });
  };
}

async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  const original = page.viewportSize()!;
  for (const [width, height] of [
    [360, 640],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${width}x${height}.png`) });
  }
  await page.setViewportSize(original);
}

test("打字时页面换了：接着打得进去；后退先问，放弃停在客户页，再后退到前一页", async ({ page }) => {
  const arrive = await openProcessingLead(page);
  await shoot(page, "01-lead-processing");
  await button(page, "打字").click();
  await box(page).fill(TEXT);
  await box(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 5));
  await arrive();
  await expect(box(page)).toBeFocused();
  await page.keyboard.type("!");
  await expect(box(page)).toHaveValue(`${TEXT.slice(0, 5)}!${TEXT.slice(5)}`);
  await shoot(page, "02-typing-after-swap");

  await back(page);
  await expect(ask(page)).toBeVisible();
  await button(page, "继续写").click();
  await expect(box(page)).toBeFocused();
  await back(page);
  await expect(ask(page)).toBeVisible();
  await button(page, "放弃").click();
  await expect(typing(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD}$`));
  await expect(review(page)).toBeVisible();
  await back(page);
  await expect(page).toHaveURL(/\/record$/);
});

test("打字时页面换了再存下：新的整理结果和“已存到手机”都在", async ({ page }) => {
  const arrive = await openProcessingLead(page);
  await button(page, "打字").click();
  await box(page).fill(TEXT);
  await arrive();
  await button(page, "存下来").click();
  await expect(typing(page)).toHaveCount(0);
  await expect(review(page)).toBeVisible();
  const notice = page.getByText(SAVED);
  await expect(notice).toBeVisible();
  // 提示条在页面骨架外面：字体、行高和颜色要和页面里的一样。
  const look = (el: Element) => getComputedStyle(el).fontFamily;
  expect(await notice.evaluate(look)).toBe(await page.locator("main").evaluate(look));
  await shoot(page, "03-saved-notice");
  expect((await storedItems(page)).map((item) => item.text)).toEqual([TEXT]);
});

test("录音时页面换了：没有停，说完了才存下一条", async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
  await page.addInitScript(() => {
    const w = window as unknown as { stops: number };
    w.stops = 0;
    const stop = MediaRecorder.prototype.stop;
    MediaRecorder.prototype.stop = function () {
      w.stops += 1;
      stop.call(this);
    };
  });
  const arrive = await openProcessingLead(page);
  await startRecording(page, /^录音$/);
  await arrive();
  expect(await page.evaluate(() => (window as unknown as { stops: number }).stops)).toBe(0);
  await expect(button(page, "说完了")).toBeEnabled();
  await button(page, "说完了").click();
  await expect(page.getByText(SAVED)).toBeVisible();
  await expect(review(page)).toBeVisible();
  expect((await storedItems(page)).map((item) => item.captureKind)).toEqual(["voice"]);
});

test("服务器一直不回应确认：三个按钮先不能点，超时以后恢复，页面没有离开", async ({ page }) => {
  await prepare(page, {
    upload: false,
    extra: async (route, _method, p) => {
      if (p === `/leads/${LEAD}`) return json(route, leadDetail({ draft: DRAFT }));
      // 收下请求，永远不回。
      if (p.endsWith("/confirm") || p === "/sync/receipts") return undefined;
      return false;
    },
  });
  await page.goto(`/leads/${LEAD}`);
  await button(page, "确认客户资料").click();
  for (const name of ["录音", "打字"]) await expect(button(page, name)).toBeDisabled();
  await button(page, "录音").scrollIntoViewIfNeeded();
  await shoot(page, "04-confirming-disabled");
  // 确认请求最多等 8 秒，再按编号查询最多 8 秒。
  await expect(button(page, "打字")).toBeEnabled({ timeout: 20_000 });
  await expect(button(page, "重新核对")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/leads/${LEAD}$`));
});

for (const order of [
  ["确认客户资料", "打字"],
  ["打字", "确认客户资料"],
])
  for (const gap of [0, 50])
    test(`先点“${order[0]}”，${gap ? `${gap} 毫秒后` : "同一瞬间"}点“${order[1]}”：只有先点的生效`, async ({
      page,
    }) => {
      let confirms = 0;
      await prepare(page, {
        upload: false,
        extra: async (route, _method, p) => {
          if (p === `/leads/${LEAD}`) return json(route, leadDetail({ draft: DRAFT }));
          if (!p.endsWith("/confirm")) return false;
          confirms += 1;
          await new Promise((done) => setTimeout(done, 500));
          return json(route, leadDetail({ confirmed_data: FIELDS, version: 1 }));
        },
      });
      await page.goto(`/leads/${LEAD}`);
      await expect(button(page, "打字")).toBeEnabled();
      await page.evaluate(
        async ({ names, ms }) => {
          // 先都找好：第二次点的是点按开始时手指下面的那个按钮。
          const [first, second] = names.map((name) =>
            [...document.querySelectorAll("button")].find((el) => el.textContent === name)!,
          );
          first.click();
          if (ms) await new Promise((done) => setTimeout(done, ms));
          second.click();
        },
        { names: order, ms: gap },
      );
      if (order[0] === "打字") {
        await box(page).fill(TEXT);
        await page.waitForTimeout(1_500);
        expect(confirms).toBe(0);
        await expect(box(page)).toHaveValue(TEXT);
      } else {
        await expect(page).toHaveURL(/\/inbox$/);
        await expect(typing(page)).toHaveCount(0);
        expect(confirms).toBe(1);
      }
    });

for (const how of ["后退", "点“客户列表”"])
  test(`确认的结果没回来就${how}，在记录首页打字：确认成功后不跳走，字还在`, async ({ page }) => {
    let answer = () => undefined as void;
    let confirmed = false;
    await prepare(page, {
      upload: false,
      extra: async (route, _method, p) => {
        if (p === `/leads/${LEAD}`) return json(route, leadDetail({ draft: DRAFT }));
        if (!p.endsWith("/confirm")) return false;
        await new Promise<void>((done) => (answer = done));
        await json(route, leadDetail({ confirmed_data: FIELDS, version: 1 }));
        confirmed = true;
      },
    });
    await page.goto("/record");
    await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
    await pushRoute(page, `/leads/${LEAD}`);
    await button(page, "确认客户资料").click();
    if (how === "后退") await back(page);
    else {
      await page.getByRole("link", { name: "返回客户列表" }).click();
      await expect(page).toHaveURL(/\/leads$/);
      await page.getByRole("navigation").getByRole("link", { name: /^记录/ }).click();
    }
    await expect(page).toHaveURL(/\/record$/);
    await page.getByRole("button", { name: /打字记录/ }).click();
    await box(page).fill(TEXT);
    answer();
    await expect.poll(() => confirmed).toBe(true);
    await page.waitForTimeout(1_500);
    await expect(page).toHaveURL(/\/record$/);
    await expect(box(page)).toHaveValue(TEXT);
  });

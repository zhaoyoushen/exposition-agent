import { expect, test, type Page, type Route } from "./support/test";
import path from "node:path";
import { apiError, FAIR, json, NOW, stub, USER_ID } from "./support/shell-stub";

/*
 * M1 两处小修（用 playwright.ea08.config.ts 运行；后端是替身，IndexedDB 是浏览器真实的，数据虚构）：
 * 1. 提交或保存 503、回执也读不懂：不叫用户刷新，留在这一页“重新确认”，改过的内容不丢
 *    （核对文字页，和共用同一句话的保存横幅）；
 * 2. 打开应用时 /me 失败、手机上还有没上传的内容：胶囊不说“已全部上传”。
 * 加 SHELL_SCREENSHOTS=1 时把两个视口的截图写到 docs/ux/screenshots/m1-retry-pill/；
 * SHOT_LABEL 是文件名前缀（缺省 after）。
 */
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/m1-retry-pill");

async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  const label = process.env.SHOT_LABEL ?? "after";
  for (const [width, height] of [
    [360, 640],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    await page.screenshot({
      path: path.join(SHOT_DIR, `${name}-${label}-${width}x${height}.png`),
    });
  }
}

const RECORD = "a0000000-0000-4000-8000-000000000001";
const EDITED = "西班牙瓦伦西亚 Casa Brisa，联系人 Marco";
type Receipt = "unreadable" | "done" | "not_done";

/** 核对文字页的替身：按顺序回答每次提交（HTTP 状态）和每次查回执。 */
async function stubReview(page: Page, submits: number[], receipts: Receipt[]) {
  const sent: { request_id: string; records: { content: string }[] }[] = [];
  let receiptCalls = 0;
  await stub(page, (route, method, p) => {
    if (p === "/me/pending")
      return json(route, {
        retry: [],
        review: [
          {
            id: RECORD,
            content: "西班牙瓦伦西亚 卡萨布里萨，联系人马可",
            original_content: "西班牙瓦伦西亚 卡萨布里萨，联系人马可",
            capture_kind: "voice",
            captured_at: "2026-03-12T08:58:00Z",
            created_by: USER_ID,
            created_by_name: "王小雨",
            is_mine: true,
            resolution: "needs_selection",
          },
        ],
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: 1,
        exhibition_timezone: "Europe/Berlin",
      });
    if (p === "/me/pending/review" && method === "POST") {
      sent.push(route.request().postDataJSON());
      const status = submits.shift() ?? 500;
      return status === 202
        ? json(route, { records: [] }, 202)
        : apiError(route, status, "UNAVAILABLE", "x");
    }
    if (p === "/sync/receipts") {
      receiptCalls += 1;
      const next = receipts.shift() ?? "unreadable";
      // 代理换成了别的页面：200，但不是约定的 JSON。
      if (next === "unreadable")
        return route.fulfill({ status: 200, contentType: "text/html", body: "<p>proxy</p>" });
      const { client_ids } = route.request().postDataJSON() as { client_ids: string[] };
      return json(route, { accepted: next === "done" ? client_ids : [] });
    }
    return false;
  });
  return { sent, receiptCalls: () => receiptCalls };
}

async function editAndSubmit(page: Page) {
  await page.goto(`/inbox/review/${RECORD}`);
  await page.getByLabel("记录文字").fill(EDITED);
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
}

async function expectRetryOffered(page: Page) {
  await expect(page.getByRole("alert").getByText("没能确认是否提交成功")).toBeVisible();
  await expect(page.getByRole("button", { name: "重新确认" })).toBeEnabled();
  await expect(page.getByLabel("记录文字")).toHaveValue(EDITED);
  await expect
    .soft(page.getByText("服务暂时不可用，请稍后再试。改过的文字还在这一页。"))
    .toBeVisible();
  await expect.soft(page.getByText("刷新")).toHaveCount(0);
}

test("核对文字 503 + 回执读不懂：重试成功，照常提交改过的文字", async ({ page }) => {
  const state = await stubReview(page, [503, 202], ["unreadable", "not_done"]);
  await editAndSubmit(page);
  await expect(page.getByRole("alert").getByText("没能确认是否提交成功")).toBeVisible();
  await shoot(page, "01-review-unreadable");
  await expectRetryOffered(page);
  await page.getByRole("button", { name: "重新确认" }).click();
  await page.getByRole("button", { name: "再提交一次" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(state.sent.map((body) => body.records[0].content)).toEqual([EDITED, EDITED]);
  expect(state.sent[1].request_id).toBe(state.sent[0].request_id);
});

test("核对文字 503 + 回执读不懂：其实已经提交，重新确认后按成功离开，不重复提交", async ({
  page,
}) => {
  const state = await stubReview(page, [503], ["unreadable", "done"]);
  await editAndSubmit(page);
  await expectRetryOffered(page);
  await page.getByRole("button", { name: "重新确认" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(state.sent).toHaveLength(1);
});

test("核对文字 503 + 回执读不懂：重试又失败，文字和“重新确认”都还在", async ({ page }) => {
  const state = await stubReview(page, [503], ["unreadable", "unreadable"]);
  await editAndSubmit(page);
  await expectRetryOffered(page);
  await page.getByRole("button", { name: "重新确认" }).click();
  await expect.poll(state.receiptCalls).toBe(2);
  await expect(page.getByRole("alert").getByText("没能确认是否提交成功")).toBeVisible();
  await shoot(page, "02-review-recheck-failed");
  await expectRetryOffered(page);
  expect(state.sent).toHaveLength(1);
});

test("公司背景保存 503 + 回执读不懂：横幅不叫用户刷新，修改还在，重新确认后按保存成功", async ({
  page,
}) => {
  const receipts = ["unreadable", "done"];
  const team = {
    id: "7ea70000-0000-4000-8000-000000000001",
    name: "展位团队",
    company_name: "Nordwind Trading",
    company_background: "",
    product_glossary: "",
    updated_at: "2026-02-01T08:00:00Z",
    can_edit: true,
  };
  await stub(page, (route, method, p) => {
    if (p === "/team")
      return method === "GET" ? json(route, team) : apiError(route, 503, "UNAVAILABLE", "x");
    if (p === "/sync/receipts") {
      if (receipts.shift() === "unreadable")
        return route.fulfill({ status: 200, contentType: "text/html", body: "<p>proxy</p>" });
      team.company_name = "Nordwind Kitchenware";
      return json(route, { accepted: route.request().postDataJSON().client_ids });
    }
    return false;
  });
  await page.goto("/me/company");
  await page.getByLabel("公司英文名").fill("Nordwind Kitchenware");
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByText("没能确认是否保存成功")).toBeVisible();
  await shoot(page, "03-save-banner");
  await expect
    .soft(page.getByText("服务暂时不可用，请稍后再试。你的修改还在这一页。"))
    .toBeVisible();
  await expect.soft(page.getByText("刷新")).toHaveCount(0);
  await expect(page.getByLabel("公司英文名")).toHaveValue("Nordwind Kitchenware");
  await page.getByRole("button", { name: "重新确认" }).click();
  await expect(page.getByText("已保存")).toBeVisible();
  await expect(page.getByLabel("公司英文名")).toHaveValue("Nordwind Kitchenware");
});

/** 服务器不处理：429 带上很长的等待时间，自动重试不会在用例里发生。 */
function refuse(route: Route, status: number) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: status === 429 ? { "Retry-After": "600" } : {},
    body: JSON.stringify({ error: { code: "UNAVAILABLE", message: "x" } }),
  });
}

/** 手机上（浏览器的 IndexedDB）还有几条内容。 */
const itemsOnPhone = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const count = open.result.transaction("items").objectStore("items").count();
          count.onsuccess = () => {
            resolve(count.result);
            open.result.close();
          };
        };
      }),
  );

/** 打开过应用、存了一条没传上去的内容之后，再打开时 `/me` 失败。 */
async function openWithQueuedItemAndMeFailing(page: Page, failure = 503, reopenAt?: Date) {
  const state = { meStatus: 200, meCalls: 0, submitStatus: 503, submits: 0 };
  await stub(page, (route, method, p) => {
    if (p === "/me") state.meCalls += 1;
    if (p === "/me" && state.meStatus !== 200) return refuse(route, state.meStatus);
    if (p === `/exhibitions/${FAIR}/conversation`)
      return json(route, { id: "c0000000-0000-4000-8000-0000000000aa", messages: [] });
    if (p === "/conversations/c0000000-0000-4000-8000-0000000000aa/messages" && method === "POST") {
      state.submits += 1;
      return state.submitStatus === 201
        ? json(
            route,
            {
              id: "m1",
              client_message_id: route.request().postDataJSON().client_message_id,
            },
            201,
          )
        : refuse(route, state.submitStatus);
    }
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    return false;
  });
  await page.goto("/record");
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill("Casa Brisa 的 Marco，要竹制砧板");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect.poll(() => state.submits).toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: /1 条未上传/ })).toBeVisible();
  // 从整页打开的第一刻起就盯着：任何一帧出现过“已全部上传”都算错。
  await page.addInitScript(() => {
    const watch = () => {
      if (document.body?.textContent?.includes("已全部上传"))
        (window as unknown as { sawSynced: boolean }).sawSynced = true;
    };
    new MutationObserver(watch).observe(document, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  state.meStatus = failure;
  if (reopenAt) await page.clock.setFixedTime(reopenAt);
  await page.reload();
  await expect(page.getByText("没有读取到你的展会")).toBeVisible();
  return state;
}

const sawSynced = (page: Page) =>
  page.evaluate(() => (window as unknown as { sawSynced?: boolean }).sawSynced === true);

test("/me 失败、手机上还有 1 条：胶囊是“1 条未上传”，从头到尾没说过“已全部上传”", async ({
  page,
}) => {
  const state = await openWithQueuedItemAndMeFailing(page);
  await page.waitForTimeout(300);
  await shoot(page, "04-me-failed-with-item");
  await expect.soft(page.getByRole("button", { name: /1 条未上传/ })).toBeVisible();
  expect.soft(await sawSynced(page)).toBe(false);
  await page.locator("button[data-sync]").click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await shoot(page, "05-me-failed-panel");
  await expect(page.getByRole("dialog", { name: "还有 1 条在这台手机上" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();

  // 重新读取成功后照常上传，这时才说“已全部上传”。
  state.meStatus = 200;
  state.submitStatus = 201;
  await page.getByRole("button", { name: "重新读取" }).click();
  await expect(page.getByRole("button", { name: /已全部上传/ })).toBeVisible();
});

test("/me 失败时点胶囊再点“立即同步”：重新读取账号，成功后上传", async ({ page }) => {
  const state = await openWithQueuedItemAndMeFailing(page);
  state.meStatus = 200;
  state.submitStatus = 201;
  const before = state.submits;
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  await page.getByRole("button", { name: "立即同步" }).click();
  await expect.poll(() => state.submits).toBeGreaterThan(before);
  await expect(page.getByText("已全部上传")).toBeVisible();
});

test("/me 失败、手机上一条都没有：照常显示“已全部上传”", async ({ page }) => {
  await stub(page, (route, _method, p) =>
    p === "/me" ? apiError(route, 503, "UNAVAILABLE", "x") : false,
  );
  await page.goto("/record");
  await expect(page.getByText("没有读取到你的展会")).toBeVisible();
  await expect(page.getByRole("button", { name: /已全部上传/ })).toBeVisible();
  await shoot(page, "06-me-failed-empty");
});

for (const [when, reopenAt] of [
  ["刚存下的", undefined],
  ["已经过了 7 天保留期的", new Date(NOW.getTime() + 8 * 86_400_000)],
] as const)
  test(`/me 回 429、手机上还有 1 条${when}：不删、不说“已全部上传”；等待期间点“立即同步”先读账号，放行后上传`, async ({
    page,
  }) => {
    const state = await openWithQueuedItemAndMeFailing(page, 429, reopenAt);
    const pill = page.locator("button[data-sync]");
    const expectKept = async () => {
      await expect(pill).toHaveText("1 条未上传");
      expect(await itemsOnPhone(page)).toBe(1);
      expect(await sawSynced(page)).toBe(false);
    };
    await expectKept();
    const submits = state.submits;
    await pill.click();
    const sync = page.getByRole("dialog").getByRole("button", { name: "立即同步" });

    // 账号还是 429：真的又读了一次 /me，没有上传，内容还在。
    const calls = state.meCalls;
    await sync.click();
    await expect.poll(() => state.meCalls).toBeGreaterThan(calls);
    await expect(page.getByText("没有读取到你的展会")).toBeVisible();
    await expectKept();
    expect(state.submits).toBe(submits);

    // 账号读到了，上传又是 429（要等 600 秒）：内容还在。
    state.meStatus = 200;
    state.submitStatus = 429;
    await sync.click();
    await expect.poll(() => state.submits).toBe(submits + 1);
    await expect(sync).not.toHaveAttribute("aria-busy", "true");
    await expectKept();

    // 等待期间再点“立即同步”：不用等满 600 秒，马上再试，这次传上去。
    state.submitStatus = 201;
    await sync.click();
    await expect(pill).toHaveText("已全部上传");
    expect(state.submits).toBe(submits + 2);
    expect(await itemsOnPhone(page)).toBe(0);
  });

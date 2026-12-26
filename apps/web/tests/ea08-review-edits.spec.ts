import { expect, test, type Page } from "@playwright/test";
import path from "node:path";
import { apiError, json, shoot, stub, USER_ID } from "./support/shell-stub";

/*
 * 核对文字页：改过的文字不能悄悄丢掉（用 playwright.ea08.config.ts 运行；后端是替身，数据虚构）。
 * 1. 应用从后台回来、重新读取失败；2. 没能确认是否提交成功时不能改；3. 这条已经被处理。
 * 加 SCREENSHOTS=1 时把 360×640、390×844 的截图写到 docs/ux/screenshots/m1-review-edits/。
 */
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/m1-review-edits");
const RECORD = "a0000000-0000-4000-8000-000000000001";
const ORIGINAL = "西班牙瓦伦西亚 卡萨布里萨，联系人马可";
const EDITED = "西班牙瓦伦西亚 Casa Brisa，联系人 Marco";
const LATER = `${EDITED}，要竹制砧板，先发目录和报价`;
const LONG = `${EDITED}，做厨房用品进口，要竹制砧板，大概一个货柜，三种尺寸。`.repeat(8);
const NOTE = "只是展会笔记，不是客户";

async function stubReview(page: Page, submits: number[] = [], receipts: string[] = []) {
  const state = {
    read: "ok" as "ok" | "gone" | "fail",
    reads: 0,
    receiptCalls: 0,
    sent: [] as { request_id: string; records: { content: string }[] }[],
  };
  await stub(page, (route, method, p) => {
    if (p === "/me/pending") {
      state.reads += 1;
      if (state.read === "fail") return apiError(route, 503, "UNAVAILABLE", "x");
      return json(route, {
        retry: [],
        review:
          state.read === "gone"
            ? []
            : [
                {
                  id: RECORD,
                  content: ORIGINAL,
                  original_content: ORIGINAL,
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
    }
    if (p === "/me/pending/review" && method === "POST") {
      state.sent.push(route.request().postDataJSON());
      const status = submits.shift() ?? 500;
      return status === 202
        ? json(route, { records: [] }, 202)
        : apiError(route, status, "UNAVAILABLE", "x");
    }
    if (p === "/sync/receipts") {
      state.receiptCalls += 1;
      const next = receipts.shift();
      if (next !== "done" && next !== "not_done") return apiError(route, 503, "UNAVAILABLE", "x");
      const { client_ids } = route.request().postDataJSON() as { client_ids: string[] };
      return json(route, { accepted: next === "done" ? client_ids : [] });
    }
    return false;
  });
  await page.goto(`/inbox/review/${RECORD}`);
  await page.getByLabel("记录文字").fill(EDITED);
  return state;
}

/** 应用从后台回到前台（外壳监听的就是这个事件），等这次读取的回答画到页面上。 */
async function foreground(page: Page, state: { reads: number }) {
  // 外壳读完本人和展会后，角标和这一页各读一次 /me/pending：等请求都停下来。
  const before = state.reads;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect.poll(() => state.reads).toBeGreaterThan(before);
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(300);
}

const text = (page: Page) => page.getByLabel("记录文字");
const button = (page: Page, name: string) => page.getByRole("button", { name });

/** 真的去改：敲键盘、点归属，都不起作用；但能全选，选中的就是全文。 */
async function expectLocked(page: Page, value: string, checked: string) {
  await text(page).focus();
  await page.keyboard.press("End");
  await page.keyboard.type("x");
  await expect(text(page)).toHaveValue(value);
  const other = checked === NOTE ? "新客户" : NOTE;
  await page.getByText(other, { exact: true }).click({ force: true });
  await expect(page.locator("input[name=review-choice]:checked")).toHaveId(
    checked === NOTE ? "choice-note" : "choice-new",
  );
  await text(page).focus();
  await page.keyboard.press("ControlOrMeta+a");
  const selected = await text(page).evaluate((el: HTMLTextAreaElement) =>
    el.value.slice(el.selectionStart, el.selectionEnd),
  );
  expect(selected).toBe(value);
}

test("回到前台读取失败两次：画面和之前一样；读取成功后照常提交", async ({ page }) => {
  const state = await stubReview(page, [202]);
  state.read = "fail";
  for (let round = 0; round < 2; round += 1) {
    await foreground(page, state);
    await expect(text(page)).toHaveValue(EDITED);
    await expect(text(page)).toBeEditable();
    await expect(page.getByText("1 / 1")).toBeVisible();
    await expect(page.getByText("读取不到这条记录")).toHaveCount(0);
  }
  await shoot(page, SHOT_DIR, "01-foreground-read-failed");
  state.read = "ok";
  await foreground(page, state);
  await expect(text(page)).toHaveValue(EDITED);
  await button(page, "文字没问题，开始整理").click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(state.sent.map((body) => body.records[0].content)).toEqual([EDITED]);
});

test("读取失败后直接提交、记录已被处理：服务器拒绝，文字和归属都还在", async ({ page }) => {
  const state = await stubReview(page, [409]);
  await page.getByText(NOTE).click();
  state.read = "fail";
  await foreground(page, state);
  await button(page, "文字没问题，开始整理").click();
  await expect(page.getByText("没有提交", { exact: true })).toBeVisible();
  await expect(text(page)).toHaveValue(EDITED);
  await expect(text(page)).toBeEditable();
  await expect(page.getByLabel(NOTE)).toBeChecked();
});

test("没能确认：改不了但能选中；查到没处理后马上能改，还是刚才那一版", async ({ page }) => {
  const state = await stubReview(page, [503, 202], ["fail", "fail", "not_done"]);
  await page.getByText(NOTE).click();
  await button(page, "文字没问题，开始整理").click();
  await expect(page.getByRole("alert").getByText("没能确认是否提交成功")).toBeVisible();
  await expectLocked(page, EDITED, NOTE);
  await shoot(page, SHOT_DIR, "02-unknown-locked");

  await button(page, "重新确认").click();
  await expect.poll(() => state.receiptCalls).toBe(2);
  await expect(button(page, "重新确认")).toBeEnabled();
  await expectLocked(page, EDITED, NOTE);

  // 列表里已经没有它：不抢先切换画面。
  state.read = "gone";
  await foreground(page, state);
  await expect(page.getByRole("alert").getByText("没能确认是否提交成功")).toBeVisible();
  state.read = "ok";
  await foreground(page, state);

  await button(page, "重新确认").click();
  await expect(button(page, "再提交一次")).toBeVisible();
  await expect(text(page)).toHaveValue(EDITED);
  await expect(page.getByLabel(NOTE)).toBeChecked();
  await text(page).fill(LATER);
  await page.getByText("新客户", { exact: true }).click();
  await expect(page.getByLabel("新客户")).toBeChecked();
  await button(page, "再提交一次").click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(state.sent.map((body) => body.records[0].content)).toEqual([EDITED, LATER]);
});

test("没能确认：查到已经提交，按成功离开", async ({ page }) => {
  const state = await stubReview(page, [503], ["fail", "done"]);
  await button(page, "文字没问题，开始整理").click();
  await button(page, "重新确认").click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(state.sent).toHaveLength(1);
});

test("这条已经被处理：长文字只读、能全选，再读取也不清掉，只能回到待处理", async ({ page }) => {
  const state = await stubReview(page);
  await text(page).fill(LONG);
  state.read = "gone";
  await foreground(page, state);
  await expect(page.getByText("这条记录已经处理过了")).toBeVisible();
  await expectLocked(page, LONG, "新客户");
  state.read = "fail";
  await foreground(page, state);
  await expect(text(page)).toHaveValue(LONG);
  await expect(button(page, "稍后")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await text(page).evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(0, 0);
    el.blur();
  });
  await shoot(page, SHOT_DIR, "03-already-processed-top", page.locator("h1"));
  await shoot(page, SHOT_DIR, "03-already-processed-bottom", page.locator("#choice-note"));
  await button(page, "回到待处理").click();
  await expect(page).toHaveURL(/\/inbox$/);
});

test("提交被拒绝、回答是一个网页（403）：不叫用户刷新，文字留着", async ({ page }) => {
  await stubReview(page);
  await page.route("**/api/v1/me/pending/review", (route) =>
    route.fulfill({ status: 403, contentType: "text/html", body: "<h1>Forbidden</h1>" }),
  );
  await button(page, "文字没问题，开始整理").click();
  await expect(page.getByText("没有提交", { exact: true })).toBeVisible();
  await expect(page.getByText("服务暂时不可用，请稍后再试。")).toBeVisible();
  await expect(page.getByText("刷新")).toHaveCount(0);
  await expect(text(page)).toHaveValue(EDITED);
  await expect(text(page)).toBeEditable();
  await shoot(page, SHOT_DIR, "04-rejected-unreadable", page.locator("h1"));
});

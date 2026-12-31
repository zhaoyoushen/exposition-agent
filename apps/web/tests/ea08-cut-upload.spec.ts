import { expect, test, type Page } from "@playwright/test";
import { prepare, RECORDED_MS, startRecording, storedItems } from "./support/write-failed";
import { NOW } from "./support/shell-stub";

/*
 * 上传被网关或代理掐断（EA-CLOUD-06；QA EA-QA-42 实测：慢的上传被网关掐断，浏览器在 HTTP/1.1 上看到 499）。
 * 录音留在手机上、显示“上传失败”、按退避自己再试；到期补传时被掐断也不删除、不进“已删除”清单。
 * 用 playwright.ea08.config.ts 运行。后端是替身：转写接口先回 499（没有正文，和网关给的一样），之后放行；
 * 录音、IndexedDB 是浏览器真实的。替身立刻回答，不是真的慢上传——真实的掐断见 QA 的证据。
 */
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
const DAY_MS = 24 * 60 * 60 * 1000;

test.beforeEach(({}, testInfo) => {
  test.skip(testInfo.project.name !== "android-pixel", "要假的麦克风，只在 Chromium 上");
});

type Gateway = { cut: number | null; transcribes: number };

/** 替身后端；`gateway.cut` 是状态码时，转写请求得到这个状态、没有正文。 */
async function prepareCut(page: Page, gateway: Gateway) {
  return prepare(page, {
    extra: (route, _method, p) => {
      if (p !== `/conversations/${NOTES}/transient-transcription`) return false;
      gateway.transcribes += 1;
      if (gateway.cut === null) return false;
      return route.fulfill({ status: gateway.cut, body: "" });
    },
  });
}

/** 录一段并存下；返回时第一次上传已经被掐断。 */
async function recordAndGetCut(page: Page, gateway: Gateway) {
  await page.goto("/record");
  await startRecording(page);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect.poll(() => gateway.transcribes).toBe(1);
  await expect
    .poll(async () => (await storedItems(page)).map((item) => item.attempts))
    .toEqual([1]);
}

/** “已删除”清单里有几条（直接读 IndexedDB）。 */
const deletedCount = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const count = open.result.transaction("deleted").objectStore("deleted").count();
          count.onsuccess = () => {
            open.result.close();
            resolve(count.result);
          };
          count.onerror = () => reject(count.error);
        };
      }),
  );

const syncPanel = (page: Page) => page.getByRole("dialog", { name: "还有 1 条在这台手机上" });

for (const status of [499, 408]) {
  test(`录音上传被掐断（${status}）：留在手机上，显示“上传失败 1 次”，不是“转写失败”；5 秒后自己再试，传上去只有一条`, async ({
    page,
  }) => {
    const gateway: Gateway = { cut: status, transcribes: 0 };
    const uploads = await prepareCut(page, gateway);
    await recordAndGetCut(page, gateway);

    const [item] = await storedItems(page);
    expect(item).toMatchObject({
      captureKind: "voice",
      state: "saved",
      attempts: 1,
      text: null,
      transcribeFailure: null,
      rejectReason: null,
      expiry: null,
    });
    expect(item.chunkCount).toBeGreaterThan(0); // 录音还在
    expect((item.lastFailure as { code: string }).code).toBe(`HTTP_${status}`);
    await page.getByRole("button", { name: /1 条未上传/ }).click();
    await expect(syncPanel(page).getByText("上传失败 1 次")).toBeVisible();
    await expect(page.getByText(/转写失败|无法上传/)).toHaveCount(0);
    expect(uploads.submits).toHaveLength(0);

    // 不点“立即同步”：过了 5 秒的退避，页面自己再传一次（测试里时钟是冻结的，所以把它拨过去）。
    gateway.cut = null;
    await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS + 6_000);
    await expect.poll(() => gateway.transcribes, { timeout: 15_000 }).toBe(2);
    await expect.poll(() => uploads.submits.length).toBe(1);
    await expect.poll(async () => (await storedItems(page)).length).toBe(0);
    expect(uploads.submits[0].client_message_id).toBe(item.id);
    expect(uploads.audio).toHaveLength(1); // 只有放行的那一次真的到了服务器
    expect(uploads.audio[0]).toBeGreaterThan(0);
    expect(await deletedCount(page)).toBe(0);
    await page.waitForTimeout(1_000);
    expect(uploads.submits).toHaveLength(1); // 没有第二条
  });
}

test("已到期的录音补传被掐断（499）：不删除、不进“已删除”清单，“已到期，等待上传”；之后“立即同步”传上去只有一条", async ({
  page,
}) => {
  const gateway: Gateway = { cut: 499, transcribes: 0 };
  const uploads = await prepareCut(page, gateway);
  await recordAndGetCut(page, gateway);
  const [saved] = await storedItems(page);

  // 8 天以后重新打开（新的一次打开）：这条已过 7 天，只试一次补传，又被掐断。
  await page.clock.setFixedTime(NOW.getTime() + 8 * DAY_MS);
  await page.reload();
  await expect.poll(() => gateway.transcribes).toBe(2);
  await expect
    .poll(async () => (await storedItems(page)).map((item) => item.expiry))
    .toEqual(["waiting"]);
  const [waiting] = await storedItems(page);
  expect(waiting).toMatchObject({ id: saved.id, state: "saved", transcribeFailure: null });
  expect(waiting.chunkCount).toBe(saved.chunkCount); // 录音原样还在
  expect(await deletedCount(page)).toBe(0);
  await expect(page.getByText("已到期，等待上传").first()).toBeVisible();
  // “N 条内容已到期删除”的提示没有出现（它的标题一直在页面里、平时是隐藏的，所以只看看得见的）。
  await expect(page.getByText(/已到期删除|转写失败/).filter({ visible: true })).toHaveCount(0);
  // 本次打开不再自己试（和没有回应、5xx 一样）。
  await page.waitForTimeout(1_500);
  expect(gateway.transcribes).toBe(2);
  expect(uploads.submits).toHaveLength(0);

  gateway.cut = null;
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  await syncPanel(page).getByRole("button", { name: "立即同步" }).click();
  await expect.poll(() => uploads.submits.length).toBe(1);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(uploads.submits[0].client_message_id).toBe(saved.id);
  expect(uploads.audio).toHaveLength(1);
  expect(await deletedCount(page)).toBe(0);
});

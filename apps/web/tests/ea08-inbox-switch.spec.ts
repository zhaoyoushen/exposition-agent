import path from "node:path";
import { expect, test, type Page, type Route } from "./support/test";
import { FAIR, json, NOW } from "./support/shell-stub";
import { LEAD, prepare, setFailWrites, storedItems } from "./support/write-failed";

/*
 * 待处理里点了切换展会，结果还没回来就打开“改为打字”或“重拍”，切换这时才完成（EA-DEVICE-08）。
 * 用 playwright.ea08.config.ts 运行，两种浏览器都跑；后端是替身，IndexedDB、焦点和键盘输入是真的。
 * 新建展会、外壳读取中等情形由 inbox-switch.test.tsx 覆盖。
 * 最后一个用例是切换失败后点“刷新”；SHELL_SCREENSHOTS=1 时截图写到 docs/ux/screenshots/ea-device-08/。
 */
const SHOTS = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-device-08");
const OTHER = "e1a0c0de-0000-4000-8000-00000000000b";
const TEXT = "Marco，要 200 把椅子";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const box = (page: Page) => page.getByLabel("记录内容");
const exhibition = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: "2026-03-14",
  default_owner_name: null,
  can_edit: true,
});
const customerOf = (id: string | null) => (id === OTHER ? "乙展的客户" : "甲展的客户");
const REVIEW = {
  id: "a0000000-0000-4000-8000-000000000001",
  content: "西班牙瓦伦西亚 卡萨布里萨，联系人马可",
  original_content: "西班牙瓦伦西亚 卡萨布里萨，联系人马可",
  capture_kind: "voice",
  capture_group_id: null,
  captured_at: "2026-03-12T08:58:00Z",
  created_by: "7d1c0e4a-1111-4a2b-8c3d-000000000001",
  created_by_name: "王小雨",
  is_mine: true,
  resolution: "needs_selection",
};
const serverError = (route: Route) =>
  json(route, { error: { code: "DOWN", message: "", retryable: true } }, 500);
/** 换了展会以后清单里的那位客户；打字屏、面板盖着时在下面。 */
const listed = (page: Page, id: string) => page.getByText(customerOf(id));

/** 打开待处理，手机上有一条没认出文字的内容；点了切换展会，请求按住不回。返回的函数让切换完成。 */
async function openSwitching(page: Page, kind: "voice" | "card") {
  let held: Route | null = null;
  let reachable = false;
  // 外壳重新读取展会清单时怎么回答：照常、按住不回、服务器出错。
  let fairs: "ok" | "hold" | "fail" = "ok";
  let heldFairs: Route | null = null;
  const conversations: string[] = [];
  const reviewed: { records: { message_id: string; content: string }[] }[] = [];
  const uploads = await prepare(page, {
    extra: (route, method, p) => {
      if (p === "/exhibitions" && fairs === "hold") {
        heldFairs = route;
        return;
      }
      if (p === "/exhibitions" && fairs === "fail") return serverError(route);
      if (p === "/exhibitions")
        return json(route, {
          items: [exhibition(FAIR, "法兰克福春季家居展"), exhibition(OTHER, "科隆五金展")],
          next_offset: null,
        });
      if (p === "/profile" && method === "PATCH") {
        held = route;
        return;
      }
      if (p === "/me/pending") {
        const id = new URL(route.request().url()).searchParams.get("exhibition_id");
        return json(route, {
          retry: [],
          review: id === FAIR ? [REVIEW] : [],
          confirm: [
            {
              draft_id: `draft-${id}`,
              lead_id: LEAD,
              contact_name: customerOf(id),
              company: null,
              created_at: NOW.toISOString(),
            },
          ],
          processing: [],
          notes_count: 0,
          needs_action: 1,
          exhibition_timezone: "Europe/Berlin",
        });
      }
      if (p === "/me/pending/review") {
        reviewed.push(route.request().postDataJSON());
        return json(route, { records: [] }, 202);
      }
      const conversation = /^\/exhibitions\/([^/]+)\/conversation$/.exec(p);
      if (conversation && !reachable)
        return json(route, { error: { code: "DOWN", message: "", retryable: true } }, 503);
      if (conversation) conversations.push(conversation[1]);
      if (p.endsWith("/transient-card-recognition"))
        return json(route, { status: "succeeded", original_text: "Lena Vogt" });
      return false;
    },
  });
  await page.goto("/record");
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  await page.evaluate(seedFailed, { kind, fair: FAIR, now: NOW.toISOString() });
  await page.goto("/inbox");
  await expect(listed(page, FAIR)).toBeVisible();
  await expect(button(page, "改为打字")).toBeVisible();

  await page.getByRole("button", { name: /法兰克福春季家居展/ }).click();
  const switcher = page.getByRole("dialog", { name: "切换展会" });
  await switcher.getByRole("button", { name: /科隆五金展/ }).click();
  await expect.poll(() => held !== null).toBe(true);
  await switcher.getByRole("button", { name: "关闭" }).click();
  await expect(switcher).toHaveCount(0);
  /** 切换的请求这时才有回答。 */
  const release = () => json(held!, { name: "王小雨", last_exhibition_id: OTHER });
  return {
    release,
    failSwitch: () => serverError(held!),
    setFairs: (next: typeof fairs) => (fairs = next),
    failHeldFairs: async () => {
      await expect.poll(() => heldFairs !== null).toBe(true);
      await serverError(heldFairs!);
    },
    reviewed,
    uploads,
    conversations,
    setReachable: () => (reachable = true),
    finishSwitch: async () => {
      await expect(listed(page, OTHER)).toHaveCount(0);
      await release();
      await expect(listed(page, OTHER)).toHaveCount(1);
      await expect(listed(page, FAIR)).toHaveCount(0);
    },
  };
}

/** 直接往 IndexedDB 里放一条没认出文字的内容：WebKit 没有假麦克风，录不了。 */
function seedFailed({ kind, fair, now }: { kind: string; fair: string; now: string }) {
  const id = "10ca1000-0000-4000-8000-000000000001";
  const item = {
    id,
    ownerUserId: "7d1c0e4a-1111-4a2b-8c3d-000000000001",
    teamId: "7ea70000-0000-4000-8000-000000000001",
    teamName: "展位团队",
    membershipEpoch: "5e5e0000-0000-4000-8000-000000000001",
    exhibitionId: fair,
    exhibitionTimeZone: "Europe/Berlin",
    target: { kind: "inbox" },
    captureGroupId: null,
    captureKind: kind,
    firstSavedAt: now,
    text: null,
    mime: kind === "card" ? "image/jpeg" : "audio/webm",
    durationMs: kind === "card" ? null : 4000,
    chunkCount: 0,
    state: "transcribe_failed",
    transcribeFailure: "no_speech",
    rejectReason: null,
    blocked: null,
    maybeSent: false,
    attempts: 1,
    lastFailure: null,
    expiry: null,
  };
  return new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("ea-device");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("items", "readwrite");
      tx.objectStore("items").put(item);
      tx.oncomplete = () => {
        open.result.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
  });
}

test("改为打字：切换完成后字、光标都在，接着打得进去；存下的是原来展会的，照常上传", async ({
  page,
}) => {
  const state = await openSwitching(page, "voice");
  await button(page, "改为打字").click();
  await box(page).fill(TEXT);
  await box(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 5));
  await state.finishSwitch();
  await expect(box(page)).toBeFocused();
  await page.keyboard.type("!");
  const typed = `${TEXT.slice(0, 5)}!${TEXT.slice(5)}`;
  await expect(box(page)).toHaveValue(typed);

  await button(page, "存下来").click();
  await expect(box(page)).toHaveCount(0);
  // 原来的录音没有了，只有打的字；它属于原来的展会，不在眼前这份清单里。
  const items = await storedItems(page);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ captureKind: "text", text: typed, exhibitionId: FAIR });
  await expect(listed(page, OTHER)).toBeVisible();

  state.setReachable();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => state.uploads.submits.length).toBe(1);
  expect(state.uploads.submits[0]).toMatchObject({ content: typed, capture_kind: "text" });
  expect(new Set(state.conversations)).toEqual(new Set([FAIR]));
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
});

test("改为打字没存进手机：切换完成以后外壳接着显示，再存还是原来的展会", async ({ page }) => {
  const state = await openSwitching(page, "voice");
  await button(page, "改为打字").click();
  await box(page).fill(TEXT);
  await state.finishSwitch();
  await setFailWrites(page, true);
  await button(page, "存下来").click();
  await expect(page.getByText(/^没存进手机。手机存储写入失败/)).toBeVisible();
  await expect(box(page)).toHaveValue(TEXT);
  await setFailWrites(page, false);
  await button(page, "存下来").click();
  await expect(box(page)).toHaveCount(0);
  expect(await storedItems(page)).toMatchObject([
    { captureKind: "text", text: TEXT, exhibitionId: FAIR },
  ]);
});

test("重拍：切换完成后名片面板还开着，新照片是原来展会的", async ({ page }) => {
  const state = await openSwitching(page, "card");
  await button(page, "重拍").click();
  const sheet = page.getByRole("dialog", { name: "拍名片" });
  await expect(sheet).toBeVisible();
  await state.finishSwitch();
  await expect(sheet).toBeVisible();

  const photo = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 900;
    canvas.height = 540;
    canvas.getContext("2d")!.fillRect(0, 0, 900, 540);
    return canvas.toDataURL("image/jpeg").split(",")[1];
  });
  await page.getByTestId("card-camera").setInputFiles({
    name: "card.jpg",
    mimeType: "image/jpeg",
    buffer: Buffer.from(photo, "base64"),
  });
  await expect(sheet).toHaveCount(0);
  const items = await storedItems(page);
  expect(items).toMatchObject([{ captureKind: "card", state: "saved", exhibitionId: FAIR }]);
  expect(items[0].id).not.toBe("10ca1000-0000-4000-8000-000000000001");
});

test("核对文字改了字，切换这时完成：不说已经处理过了，还能改、能提交，之后回到新展会的清单", async ({
  page,
}) => {
  const state = await openSwitching(page, "voice");
  await page.getByRole("link", { name: REVIEW.content }).click();
  const text = page.getByLabel("记录文字");
  await expect(text).toHaveValue(REVIEW.content);
  await text.fill("Casa Brisa，联系人 Marco");
  const reread = page.waitForResponse((response) => response.url().includes("/me/pending?"));
  await state.release();
  expect((await reread).url()).toContain(FAIR);
  await expect(text).toBeEditable();
  await expect(page.getByText("这条记录已经处理过了")).toHaveCount(0);
  await text.fill("Casa Brisa，联系人 Marco，要报价");
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(listed(page, OTHER)).toBeVisible();
  expect(state.reviewed).toMatchObject([
    { records: [{ message_id: REVIEW.id, content: "Casa Brisa，联系人 Marco，要报价" }] },
  ]);
});

async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  const original = page.viewportSize()!;
  await page.setViewportSize({ width: 360, height: 640 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(SHOTS, `${name}-360x640.png`) });
  await page.setViewportSize(original);
}

test("核对文字改了字，切换失败，点“刷新”：刷新中、刷新失败、读好以后字都在，能提交", async ({
  page,
}) => {
  const state = await openSwitching(page, "voice");
  await page.getByRole("link", { name: REVIEW.content }).click();
  const text = page.getByLabel("记录文字");
  const edited = "Casa Brisa，联系人 Marco，要报价";
  await text.fill(edited);
  await state.failSwitch();
  await expect(page.getByText("操作没有完成")).toBeVisible();

  state.setFairs("hold");
  await button(page, "刷新").click();
  await expect(page.getByText("正在读取…")).toBeVisible();
  await expect(text).toHaveValue(edited);
  await shoot(page, "01-review-refreshing");

  state.setFairs("fail");
  await state.failHeldFairs();
  await expect(page.getByText("没有读取到你的展会")).toBeVisible();
  await expect(text).toHaveValue(edited);
  await shoot(page, "02-review-refresh-failed");

  state.setFairs("ok");
  await button(page, "重新读取").click();
  await expect(page.getByText("没有读取到你的展会")).toHaveCount(0);
  await expect(text).toHaveValue(edited);
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  expect(state.reviewed).toMatchObject([{ records: [{ message_id: REVIEW.id, content: edited }] }]);
});

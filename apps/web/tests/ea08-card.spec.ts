import { expect, test, type Locator, type Page, type Route } from "./support/test";
import path from "node:path";
import { pushRoute, storedItems } from "./support/write-failed";

/*
 * EA-09 拍名片的浏览器测试和截图；和 ea08-device.spec.ts 同一个配置（两个手机项目）：
 *   npx playwright test -c playwright.ea08.config.ts tests/ea08-card.spec.ts --project=android-pixel
 * 加 SHELL_SCREENSHOTS=1 时把 360×640、390×844 的截图写到 docs/ux/screenshots/ea-09-review/。
 *
 * 接口是替身，识别结果也是写死的：这里只验证页面、照片处理和手机队列，不代表能识别真实名片。
 * 系统相机打不开，用“选文件”代替。名片和人都是虚构的。
 */

const NOW = new Date("2026-03-12T09:24:00Z");
const USER_ID = "7d1c0e4a-1111-4a2b-8c3d-000000000001";
const FAIR = "e1a0c0de-0000-4000-8000-00000000000a";
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
const TEAM = "7ea70000-0000-4000-8000-000000000001";
const SHOT_DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-09-review");
const VIEWPORTS = [
  { width: 360, height: 640 },
  { width: 390, height: 844 },
];
const CARD_TEXT = "Lena Vogt\nNordlicht Haushalt GmbH\nlena.vogt@example.com\n28195 Bremen";
const OWN = { recipient: "own_server", name: "", outside_mainland_china: false };

type Backend = {
  card: { recipient: string; name: string; outside_mainland_china: boolean } | null;
  /** 识别接口的回答；设成错误码就是失败。 */
  recognition: { text: string } | { code: string } | { limited: number };
  /** 识别接口等多久才回答（毫秒）。 */
  slow?: number;
  photos: { type: string | undefined; body: Buffer }[];
  submits: Record<string, unknown>[];
  reviews: Record<string, unknown>[];
  review: Record<string, unknown>[];
  /** `GET /leads/{id}` 的回答：客户页的用例才需要。 */
  lead?: Record<string, unknown>;
};

function backend(values: Partial<Backend> = {}): Backend {
  return {
    card: { recipient: "third_party", name: "阿里云百炼", outside_mainland_china: false },
    recognition: { text: CARD_TEXT },
    photos: [],
    submits: [],
    reviews: [],
    review: [],
    ...values,
  };
}

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

function session() {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400;
  const token = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: USER_ID, exp, role: "authenticated" })}.sig`;
  return JSON.stringify({
    access_token: token,
    refresh_token: "ea09-refresh",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    user: { id: USER_ID, aud: "authenticated", role: "authenticated", email: "lena@example.test" },
  });
}

async function open(page: Page, state: Backend, url = "/record") {
  await page.clock.setFixedTime(NOW);
  await page.addInitScript((value) => localStorage.setItem("ea-auth-session", value), session());
  await page.route("http://127.0.0.1:54399/auth/v1/**", (route) => route.fulfill({ status: 200 }));
  const fair = {
    id: FAIR,
    name: "法兰克福春季家居展",
    timezone: "Europe/Berlin",
    start_date: "2026-03-11",
    end_date: "2026-03-14",
    default_owner_name: null,
    team_id: TEAM,
    created_by: USER_ID,
    created_at: "2026-02-01T08:00:00Z",
    updated_at: "2026-02-01T08:00:00Z",
    can_edit: true,
  };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const p = new URL(request.url()).pathname.replace("/api/v1", "");
    if (p === "/me")
      return json(route, {
        user_id: USER_ID,
        display_name: "王小雨",
        role: "admin",
        membership_epoch: "e0000000-0000-4000-8000-000000000001",
        team: {
          id: TEAM,
          name: "Nordwind 外贸",
          company_name: "",
          company_background: "",
          product_glossary: "",
          updated_at: "2026-02-01T08:00:00Z",
          can_edit: true,
        },
        data_flow: { transcription: OWN, extraction: OWN, card: state.card },
      });
    if (p === "/profile") return json(route, { last_exhibition_id: FAIR });
    if (p === "/exhibitions") return json(route, { items: [fair], next_offset: null });
    if (p === `/exhibitions/${FAIR}`) return json(route, fair);
    if (p === `/exhibitions/${FAIR}/summary`)
      return json(route, { recorded_today: 14, needs_action: 5, confirmed: 9 });
    if (p === "/me/pending")
      return json(route, {
        retry: [],
        review: state.review,
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: state.review.length ? 1 : 0,
        exhibition_timezone: "Europe/Berlin",
      });
    if (p === "/me/pending/review") {
      state.reviews.push(request.postDataJSON() as Record<string, unknown>);
      return json(route, { records: [] }, 202);
    }
    if (p === `/exhibitions/${FAIR}/conversation`) return json(route, { id: NOTES, messages: [] });
    if (p === `/conversations/${NOTES}/transient-card-recognition`) {
      state.photos.push({
        type: request.headers()["content-type"],
        body: request.postDataBuffer() ?? Buffer.alloc(0),
      });
      if (state.slow) await new Promise((resolve) => setTimeout(resolve, state.slow));
      if ("limited" in state.recognition)
        return route.fulfill({
          status: 429,
          contentType: "application/json",
          headers: { "Retry-After": String(state.recognition.limited) },
          body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "" } }),
        });
      return json(
        route,
        "text" in state.recognition
          ? { status: "succeeded", original_text: state.recognition.text }
          : { status: "failed", original_text: null, error_code: state.recognition.code },
      );
    }
    if (p === `/conversations/${NOTES}/messages`) {
      const body = request.postDataJSON() as Record<string, unknown>;
      state.submits.push(body);
      return json(route, { id: "m1", client_message_id: body.client_message_id }, 201);
    }
    if (state.lead && p === `/leads/${state.lead.id}`) return json(route, state.lead);
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    return json(route, { error: { code: "NOT_STUBBED", message: p } }, 500);
  });
  await page.goto(url);
}

/** 在页面里画一张虚构名片（PNG，比上限大，用来检查缩放和转 JPEG）。 */
async function cardImage(page: Page): Promise<Buffer> {
  const data = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 3000;
    canvas.height = 1800;
    const pen = canvas.getContext("2d")!;
    pen.fillStyle = "#f7f7f2";
    pen.fillRect(0, 0, 3000, 1800);
    pen.fillStyle = "#15282a";
    pen.font = "bold 220px sans-serif";
    pen.fillText("Lena Vogt", 200, 500);
    pen.font = "130px sans-serif";
    pen.fillText("Nordlicht Haushalt GmbH", 200, 800);
    pen.fillText("lena.vogt@example.com", 200, 1300);
    return canvas.toDataURL("image/png");
  });
  return Buffer.from(data.split(",")[1], "base64");
}

async function takePhoto(page: Page, source: "card-camera" | "card-album" = "card-camera") {
  const buffer = await cardImage(page);
  await page.getByTestId(source).setInputFiles({ name: "card.png", mimeType: "image/png", buffer });
}

/** 第一次拍名片前先出数据去向说明；点“知道了，继续”直接打开相机。 */
async function acceptNotice(page: Page) {
  const notice = page.getByRole("dialog", { name: "记下的内容会去哪里" });
  await page.getByRole("button", { name: "拍照" }).click();
  await expect(notice).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await notice.getByRole("button", { name: "知道了，继续" }).click();
  await chooser;
  await expect(notice).toBeHidden();
}

async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  const project = test.info().project.name;
  for (const viewport of VIEWPORTS) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(150);
    await page.screenshot({
      path: path.join(SHOT_DIR, `${name}-${viewport.width}x${viewport.height}-${project}.png`),
    });
  }
}

/** JPEG 的宽高（SOF 段）。 */
function jpegSize(body: Buffer): [number, number] {
  expect([...body.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  let at = 2;
  while (at < body.length) {
    const marker = body[at + 1];
    if (marker >= 0xc0 && marker <= 0xc3)
      return [body.readUInt16BE(at + 7), body.readUInt16BE(at + 5)];
    at += 2 + body.readUInt16BE(at + 2);
  }
  throw new Error("no size");
}

const openSheet = (page: Page) => page.getByRole("button", { name: /拍名片/ }).click();
const status = (page: Page) => page.getByRole("main").getByRole("status");

test("服务器没有配置名片识别：不显示“拍名片”", async ({ page }) => {
  await open(page, backend({ card: null }));
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /拍名片/ })).toHaveCount(0);
});

test("面板里一直写着照片发给谁，跟着服务器配置走", async ({ page }) => {
  const state = backend();
  await open(page, state);
  await shoot(page, "01-home");
  await openSheet(page);
  const line = page.getByRole("dialog", { name: "拍名片" }).getByText(/照片会发给/);
  await expect(line).toHaveText("照片会发给阿里云百炼认出上面的文字，服务器不保留照片。");
  await shoot(page, "02-sheet");
  state.card = { recipient: "third_party", name: "Acme", outside_mainland_china: true };
  await page.reload();
  await openSheet(page);
  await expect(line).toHaveText(/照片会发给 Acme 认出.*照片会传到境外。$/);
});

test("第一次拍名片前先看数据去向说明；看过就不再出，换了服务商再出一次", async ({ page }) => {
  const state = backend();
  await open(page, state);
  await openSheet(page);
  await page.getByRole("button", { name: "从相册选" }).click();
  const notice = page.getByRole("dialog", { name: "记下的内容会去哪里" });
  await expect(notice).toContainText("名片照片会发给阿里云百炼，认出上面的文字。");
  await shoot(page, "11-notice-before-card");
  await notice.getByRole("button", { name: "先不拍" }).click();
  await expect(notice).toBeHidden();
  await expect(page.getByRole("dialog", { name: "拍名片" })).toBeHidden();

  await openSheet(page);
  await acceptNotice(page);
  // 看过了：再点直接打开相册。
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "从相册选" }).click();
  await chooser;

  state.card = { ...state.card!, name: "Acme" };
  await page.reload();
  await openSheet(page);
  await page.getByRole("button", { name: "拍照" }).click();
  await expect(notice).toContainText("名片照片会发给 Acme，认出上面的文字。");
});

test("同步时读到名片识别换了服务商：不用重新打开，下一次拍名片前再出一次说明", async ({ page }) => {
  const state = backend();
  await open(page, state);
  await openSheet(page);
  await acceptNotice(page);
  await page.getByRole("dialog", { name: "拍名片" }).press("Escape");
  await expect(page.getByRole("dialog", { name: "拍名片" })).toBeHidden();

  // 服务器换了服务商；页面一直开着，没有切到后台。存一条文字，同步上传前读 /me 时读到新的配置。
  state.card = { ...state.card!, name: "Acme" };
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill("汉堡的 Nordlicht 要硅胶收纳盒样品");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect.poll(() => state.submits.length).toBe(1);

  await openSheet(page);
  await expect(page.getByRole("dialog", { name: "拍名片" }).getByText(/照片会发给/)).toHaveText(
    "照片会发给 Acme 认出上面的文字，服务器不保留照片。",
  );
  const notice = page.getByRole("dialog", { name: "记下的内容会去哪里" });
  await page.getByRole("button", { name: "拍照" }).click();
  await expect(notice).toContainText("名片照片会发给 Acme，认出上面的文字。");
});

test("拍名片再打字：照片缩成 JPEG 只传去识别，两条同组提交", async ({ page }) => {
  const state = backend();
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await expect(page.getByRole("heading", { name: "名片已存到手机" })).toBeVisible();
  await expect(status(page).filter({ hasText: "已识别，在“待处理”里核对。" })).toBeVisible();
  await expect(page.getByRole("button", { name: "重拍" })).toHaveCount(0);
  await expect(page.getByAltText("名片照片")).toHaveCount(0);
  await shoot(page, "05-recognized");
  await page.getByRole("button", { name: /打字补充/ }).click();
  await page.getByLabel("记录内容").fill("要 500 个保温杯");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  await expect.poll(() => state.submits.length).toBe(2);

  expect(state.photos).toHaveLength(1);
  expect(state.photos[0].type).toBe("image/jpeg");
  expect(jpegSize(state.photos[0].body)).toEqual([2048, 1229]);
  const [card, text] = state.submits;
  expect(card).toMatchObject({ capture_kind: "card", content: CARD_TEXT });
  expect(text).toMatchObject({ capture_kind: "text", content: "要 500 个保温杯" });
  expect(card.capture_group_id).toBeTruthy();
  expect(text.capture_group_id).toBe(card.capture_group_id);

  // 离开 06-02 之后再记的是另一位客户。
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill("下一位");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect.poll(() => state.submits.length).toBe(3);
  expect(state.submits[2].capture_group_id).toBeNull();
});

test("名片还在识别时打字补一句：名片一传完就接着传，不等每分钟的检查", async ({ page }) => {
  const state = backend({ slow: 5_000 });
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await page.getByRole("button", { name: /打字补充/ }).click();
  await page.getByLabel("记录内容").fill("要 500 个保温杯");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  expect(state.submits).toHaveLength(0); // 名片还在识别
  // 识别 5 秒，再留几秒：两条都到了。以前补的那句要等到下一次每分钟的检查。
  await expect.poll(() => state.submits.length, { timeout: 10_000 }).toBe(2);
  expect(state.submits.map((body) => body.capture_kind)).toEqual(["card", "text"]);
  expect(state.photos).toHaveLength(1);
});

test("识别暂时失败：照片留着、自动再试；点底部“记录”结束这一屏", async ({ page }) => {
  const state = backend({ recognition: { code: "CARD_RECOGNITION_TIMEOUT" } });
  await open(page, state);
  await openSheet(page);
  await takePhoto(page, "card-album");
  await expect(
    status(page).filter({ hasText: "暂时识别不了，稍后会自动再试。照片还在手机上。" }),
  ).toBeVisible();
  await expect(page.getByAltText("名片照片")).toBeVisible();
  await shoot(page, "03-saved-retrying");
  await page.getByRole("link", { name: "记录" }).click();
  await expect(page.getByRole("button", { name: /说一位客户/ })).toBeVisible();
  await expect(page.getByText("还在手机上 1 条")).toBeVisible();
});

test("没认出文字：待处理里重拍，新照片识别成功", async ({ page }) => {
  const state = backend({ recognition: { code: "CARD_NO_TEXT" } });
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await expect(status(page).filter({ hasText: "没认出文字，照片可能太暗或反光。" })).toBeVisible();
  await shoot(page, "04-saved-no-text");
  await page.getByRole("link", { name: /待处理/ }).click();
  await expect(page.getByRole("main").getByText("未命名客户 · 名片")).toBeVisible();
  await expect(page.getByRole("main").getByText(/照片可能太暗或反光/)).toBeVisible();
  await shoot(page, "06-inbox-no-text");

  await page.getByRole("button", { name: "改为打字" }).click();
  await expect(page.getByLabel("记录内容")).toBeVisible();
  await page.getByRole("button", { name: "关闭" }).click();

  state.recognition = { text: CARD_TEXT };
  await page.getByRole("button", { name: "重拍" }).click();
  await takePhoto(page);
  await expect.poll(() => state.submits.length).toBe(1);
  await expect(page.getByRole("main").getByText("未命名客户 · 名片")).toHaveCount(0);
});

test("没有配置名片识别时传上来的：待处理里“重新识别”，没有“重拍”", async ({ page }) => {
  const state = backend({ recognition: { code: "CARD_RECOGNITION_NOT_CONFIGURED" } });
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await expect(status(page).filter({ hasText: "名片识别暂时用不了，请稍后再试。" })).toBeVisible();
  await page.getByRole("link", { name: /待处理/ }).click();
  const main = page.getByRole("main");
  await expect(main.getByText(/名片识别暂时用不了，请稍后再试。/)).toBeVisible();
  await expect(main.getByText("识别失败")).toBeVisible();
  await expect(main.getByRole("button", { name: "重拍" })).toHaveCount(0);
  state.recognition = { text: CARD_TEXT };
  await main.getByRole("button", { name: "重新识别" }).click();
  await expect.poll(() => state.submits.length).toBe(1);
});

test("不是图片：面板里红字提示，不进队列；相机里取消：面板关掉", async ({ page }) => {
  await open(page, backend());
  await openSheet(page);
  await page
    .getByTestId("card-album")
    .setInputFiles({ name: "x.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not an image") });
  await expect(page.getByText("这个文件不是图片，请换一张。")).toBeVisible();
  await shoot(page, "07-not-image");
  await page
    .getByTestId("card-camera")
    .evaluate((input) => input.dispatchEvent(new Event("cancel", { bubbles: true })));
  await expect(page.getByRole("dialog", { name: "拍名片" })).toBeHidden();
  await expect(page.getByText(/还在手机上/)).toHaveCount(0);
});

/** “补充一条”用的客户：没有草稿，没有记录。 */
const LEAD = {
  id: "1ead0000-0000-4000-8000-000000000018",
  exhibition_id: FAIR,
  exhibition_name: "法兰克福春季家居展",
  exhibition_timezone: "Europe/Berlin",
  conversation_id: "c0000000-0000-4000-8000-0000000000bb",
  version: 0,
  confirmed_data: null,
  recorder_name: "王小雨",
  first_captured_at: "2026-03-12T09:14:00Z",
  draft: null,
  older_messages_before: null,
  messages: [],
  processing: {
    state: "idle",
    count: 0,
    run_id: null,
    error_code: null,
    failure_kind: null,
    has_pending_draft: false,
  },
};
const LEAD_URL = new RegExp(`/leads/${LEAD.id}$`);

/** 手机存储写满：照片存不进本机队列。 */
const failWrites = (page: Page) =>
  page.evaluate(() => {
    const original = IDBObjectStore.prototype.add;
    (window as unknown as { restoreAdd: () => void }).restoreAdd = () => {
      IDBObjectStore.prototype.add = original;
    };
    IDBObjectStore.prototype.add = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
  });

/** 只有照片写不进去（`chunks`），文字照常能存：“改为打字”就是为这时准备的。 */
const failPhotoWrites = (page: Page) =>
  page.evaluate(() => {
    const original = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (this: IDBObjectStore, ...args) {
      if (this.name === "chunks") throw new DOMException("full", "QuotaExceededError");
      return original.apply(this, args);
    };
  });

const restoreWrites = (page: Page) =>
  page.evaluate(() => (window as unknown as { restoreAdd: () => void }).restoreAdd());

/** 是不是还停在阻断面板多放的那条历史记录上（`use-stay-on-back.ts`）。 */
const onExtraEntry = (page: Page) =>
  page.evaluate(() => Boolean((history.state as Record<string, unknown>)?.__eaStayOnBack));

/** 从记录首页到客户页（历史里有上一页），拍名片，存不进手机，出现面板。 */
async function failOnCustomerPage(page: Page) {
  await open(page, backend({ lead: LEAD }));
  await expect(page.getByRole("button", { name: /拍名片/ })).toBeVisible();
  await page.goto(`/leads/${LEAD.id}`);
  await expect(page.getByRole("button", { name: "拍名片" })).toBeVisible();
  await failWrites(page);
  await openSheet(page);
  await takePhoto(page);
  const panel = page.getByRole("alertdialog", { name: "这张名片没存进手机" });
  await expect(panel).toBeVisible();
  return panel;
}

test("手机存储写入失败：照片留在页面上，再存一次后照常进入下一屏", async ({ page }) => {
  await open(page, backend());
  await expect(page.getByRole("button", { name: /拍名片/ })).toBeVisible();
  await failWrites(page);
  await openSheet(page);
  await takePhoto(page);
  const panel = page.getByRole("alertdialog", { name: "这张名片没存进手机" });
  await expect(panel).toBeVisible();
  await shoot(page, "08-write-failed");
  await restoreWrites(page);
  await page.goBack({ timeout: 3000 }).catch(() => undefined);
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "再存一次" }).click();
  const saved = page.getByRole("heading", { name: "名片已存到手机" });
  await expect(saved).toBeVisible();
  // 面板关闭时会退掉它多放的那条历史记录，稍后才完成：这一屏不能被它带走。
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(saved).toBeVisible();
  await expect(page).toHaveURL(/\/record$/);
  expect(await onExtraEntry(page)).toBe(false);
});

test("客户页“补充一条”，名片没存进手机：后退面板还在；存下后留在这位客户，再后退一次就离开", async ({
  page,
}) => {
  const panel = await failOnCustomerPage(page);
  await page.goBack({ timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(300);
  await expect(panel).toBeVisible();
  await expect(page).toHaveURL(LEAD_URL);
  await restoreWrites(page);
  await panel.getByRole("button", { name: "再存一次" }).click();
  await expect(page.getByText("名片已存到手机，识别后补充给这位客户。")).toBeVisible();
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(LEAD_URL);
  expect(await onExtraEntry(page)).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(/\/record$/);
});

test("客户页“补充一条”，名片没存进手机，改为打字：✕ 和后退回到面板；存下文字后留在这位客户", async ({
  page,
}) => {
  const panel = await failOnCustomerPage(page);
  await panel.getByRole("button", { name: "改为打字记下要点" }).click();
  const box = page.getByRole("textbox", { name: "记录内容" });
  await expect(box).toBeVisible();
  await expect(panel).toHaveCount(0);
  // 没写字：✕ 和后退都直接回到面板，照片还在。
  await page.getByRole("button", { name: "关闭" }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "改为打字记下要点" }).click();
  await page.goBack({ timeout: 3000 }).catch(() => undefined);
  await expect(panel).toBeVisible();
  // 写了字：先问，说明照片还在。
  await panel.getByRole("button", { name: "改为打字记下要点" }).click();
  await box.fill("要 500 个保温杯");
  await page.getByRole("button", { name: "关闭" }).click();
  const ask = page.getByRole("dialog", { name: "放弃这段文字？" });
  await expect(ask).toContainText("写好的内容不会保存。照片还在。");
  await shoot(page, "22-typing-close-confirm");
  await ask.getByRole("button", { name: "放弃", exact: true }).click();
  await expect(panel).toBeVisible();
  // 文字也存不进去时两样都留着；存进去以后面板和照片都没有了。
  await panel.getByRole("button", { name: "改为打字记下要点" }).click();
  await expect(box).toHaveValue("");
  await box.fill("要 500 个保温杯");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "没存进手机。" })).toBeVisible();
  await restoreWrites(page);
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByText("已存到手机，联网后自动补充给这位客户。")).toBeVisible();
  await expect(box).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  await page.waitForTimeout(300);
  await expect(page).toHaveURL(LEAD_URL);
  expect(await onExtraEntry(page)).toBe(false);
});

test("放弃这张名片：先确认；Esc、后退、“先不放弃”都不算；确认后照片没有了，能马上再拍", async ({
  page,
}) => {
  const panel = await failOnCustomerPage(page);
  const again = panel.getByRole("button", { name: "再存一次" });
  await expect(again).toBeFocused();
  await page.setViewportSize(VIEWPORTS[0]);
  /** 标题、正文和按钮都在一屏里，面板里不用滚动。 */
  const fits = (dialog: Locator) =>
    dialog.evaluate((el) => {
      const body = el.querySelector("[data-sheet-body]")!;
      return body.scrollHeight <= body.clientHeight && el.getBoundingClientRect().top >= 0;
    });
  expect(await fits(panel)).toBe(true);
  const giveUp = panel.getByRole("button", { name: "放弃这张名片" });
  expect((await giveUp.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await shoot(page, "20-panel-give-up");
  await giveUp.click();
  const confirm = page.getByRole("alertdialog", { name: "放弃这张名片？" });
  await expect(confirm).toContainText("这张照片会被删除，不能恢复。");
  const keep = confirm.getByRole("button", { name: "先不放弃" });
  await expect(keep).toBeFocused();
  expect(await fits(confirm)).toBe(true);
  await shoot(page, "21-give-up-confirm");
  await keep.click();
  await expect(again).toBeFocused();
  // 连按 Esc（其中有被浏览器强行关掉的）和后退：回到面板，照片还在。
  for (let i = 0; i < 6; i += 1) {
    await giveUp.evaluate((el: HTMLElement) => el.click()); // 不产生点按
    await expect(confirm).toBeVisible();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(50);
    await expect(again).toBeFocused();
  }
  await giveUp.click();
  await page.evaluate(() => history.back());
  await expect(again).toBeFocused();
  await page.waitForTimeout(300);
  await giveUp.click();
  await confirm.getByRole("button", { name: "放弃这张名片" }).click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(page).toHaveURL(LEAD_URL);
  await expect(page.getByText(/已存到手机/)).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(await onExtraEntry(page)).toBe(false);
  expect(await storedItems(page)).toHaveLength(0);
  await restoreWrites(page);
  await openSheet(page);
  await takePhoto(page);
  await expect(page.getByText("名片已存到手机，识别后补充给这位客户。")).toBeVisible();
});

test("名片没存进手机时用别的办法到了另一页：带回记录页，照片还在，存下后进入下一屏", async ({
  page,
}) => {
  await open(page, backend());
  await expect(page.getByRole("button", { name: /拍名片/ })).toBeVisible();
  await failWrites(page);
  await openSheet(page);
  await takePhoto(page);
  const panel = page.getByRole("alertdialog", { name: "这张名片没存进手机" });
  await expect(panel).toBeVisible();
  await pushRoute(page, "/me");
  await expect(page).toHaveURL(/\/me$/);
  await expect(panel).toBeVisible();
  await expect(page).toHaveURL(/\/record$/);
  await expect(panel).toBeVisible();
  await restoreWrites(page);
  await panel.getByRole("button", { name: "再存一次" }).click();
  await expect(page.getByRole("heading", { name: "名片已存到手机" })).toBeVisible();
  await expect(page).toHaveURL(/\/record$/);
});

test("待处理里“重拍”没存成、改为打字：文字代替那张名片，不多出一条", async ({ page }) => {
  const state = backend({ recognition: { code: "CARD_NO_TEXT" } });
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await expect(status(page).filter({ hasText: "没认出文字" })).toBeVisible();
  await page.getByRole("link", { name: /待处理/ }).click();
  // 记录页那一屏也有“重拍”：等换到待处理再点。
  await expect(page.getByRole("main").getByText("未命名客户 · 名片")).toBeVisible();
  await expect(page).toHaveURL(/\/inbox$/);
  await failPhotoWrites(page);
  await page.getByRole("button", { name: "重拍" }).click();
  await takePhoto(page);
  const panel = page.getByRole("alertdialog", { name: "这张名片没存进手机" });
  await panel.getByRole("button", { name: "改为打字记下要点" }).click();
  await page.getByLabel("记录内容").fill("Lena Vogt，要 500 个保温杯");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect.poll(() => state.submits.length).toBe(1);
  expect(state.submits[0]).toMatchObject({
    capture_kind: "text",
    content: "Lena Vogt，要 500 个保温杯",
  });
  await expect(panel).toHaveCount(0);
  await expect.poll(async () => (await storedItems(page)).length).toBe(0);
  expect(state.submits).toHaveLength(1);
});

test("拍完名片再打字，文字没存成：再存以后仍和名片同一组", async ({ page }) => {
  const state = backend();
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await expect.poll(() => state.submits.length).toBe(1);
  await page.getByRole("button", { name: /打字补充/ }).click();
  await page.getByLabel("记录内容").fill("要 500 个保温杯");
  await failWrites(page);
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "没存进手机。" })).toBeVisible();
  await restoreWrites(page);
  await page.getByRole("button", { name: "存下来" }).click();
  await expect.poll(() => state.submits.length).toBe(2);
  expect(state.submits[0].capture_group_id).toBeTruthy();
  expect(state.submits[1].capture_group_id).toBe(state.submits[0].capture_group_id);
});

test("核对文字：同组的录音和名片是一项，一起提交", async ({ page }) => {
  const record = (id: string, kind: string, content: string) => ({
    id,
    content,
    original_content: content,
    capture_kind: kind,
    capture_group_id: "9a000000-0000-4000-8000-000000000001",
    captured_at: "2026-03-12T09:14:00Z",
    created_by: USER_ID,
    is_mine: true,
    resolution: "needs_selection",
  });
  const card = record("a0000000-0000-4000-8000-000000000001", "card", CARD_TEXT);
  const voice = record("a0000000-0000-4000-8000-000000000002", "voice", "莱娜要 500 个保温杯");
  const state = backend({ review: [card, voice] });
  await open(page, state, "/inbox");
  await expect(page.getByText("录音 + 名片")).toBeVisible();
  await shoot(page, "09-inbox-group");
  await page.getByRole("link", { name: /莱娜要 500/ }).click();
  await expect(page).toHaveURL(/\/inbox\/review\//, { timeout: 30_000 }); // 开发服务器第一次编译
  await expect(page.getByLabel("录音转写的文字")).toHaveValue("莱娜要 500 个保温杯");
  await page.getByLabel("名片上识别出的文字").fill(`${CARD_TEXT}\n改过`);
  await shoot(page, "10-review-group");
  // 只改了第二条（名片）：后退和“稍后”都先问，留下后文字还在。
  const leave = page.getByRole("dialog", { name: "改过的文字还没提交" });
  for (const go of [
    () => page.goBack({ timeout: 3000 }).catch(() => undefined),
    () => page.getByRole("button", { name: "稍后" }).click(),
  ]) {
    await go();
    await expect(leave).toBeVisible();
    await page.waitForTimeout(600); // 面板刚出现时按钮不响应（防连点）
    await leave.getByRole("button", { name: "留在这里" }).click();
    await expect(leave).toBeHidden();
    await expect(page.getByLabel("名片上识别出的文字")).toHaveValue(`${CARD_TEXT}\n改过`);
  }
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  await expect.poll(() => state.reviews.length).toBe(1);
  expect(state.reviews[0]).toMatchObject({
    target: "new",
    records: [
      { message_id: voice.id, content: voice.content },
      { message_id: card.id, content: `${CARD_TEXT}\n改过` },
    ],
  });
});

test("核对页改到一半，之前拍的名片没存成：后退名片面板还在；存下后后退先问，仍然离开到待处理", async ({
  page,
}) => {
  const id = "a0000000-0000-4000-8000-000000000003";
  const record = {
    id,
    content: "汉堡的 Nordlicht",
    original_content: "汉堡的 Nordlicht",
    capture_kind: "voice",
    captured_at: "2026-03-12T09:14:00Z",
    created_by: USER_ID,
    is_mine: true,
    resolution: "needs_selection",
  };
  // 慢手机：照片写进存储之前等测试放行，这时用户已经到了核对页。
  await page.addInitScript(() => {
    const w = window as unknown as { letGo: () => void; writing: boolean };
    const gate = new Promise<void>((resolve) => (w.letGo = resolve));
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function () {
      if (this.type === "image/jpeg") {
        w.writing = true;
        await gate;
      }
      return original.call(this);
    };
  });
  await open(page, backend({ review: [record] }));
  await expect(page.getByRole("button", { name: /拍名片/ })).toBeVisible();
  await failWrites(page);
  await openSheet(page);
  await takePhoto(page);
  await page.waitForFunction(() => (window as unknown as { writing?: boolean }).writing);
  await pushRoute(page, `/inbox/review/${id}`);
  const review = new RegExp(`/inbox/review/${id}$`);
  await expect(page).toHaveURL(review, { timeout: 30_000 });
  const text = page.locator("#review-text");
  await text.fill("汉堡的 Nordlicht，改过");
  const card = page.getByRole("alertdialog", { name: "这张名片没存进手机" });
  const leave = page.getByRole("dialog", { name: "改过的文字还没提交" });
  await expect(card).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { letGo: () => void }).letGo());
  await expect(card).toBeVisible();

  // 后退一次：名片面板还在，不叠一个离开面板，也不换页。
  await page.evaluate(() => history.back());
  await page.waitForTimeout(1500);
  await expect(card).toBeVisible();
  await expect(leave).toHaveCount(0);
  await expect(page).toHaveURL(review);

  // 存下以后，改过的文字还在，后退照常先问。
  await restoreWrites(page);
  await card.getByRole("button", { name: "再存一次" }).click();
  await expect(card).toHaveCount(0);
  await page.waitForTimeout(500); // 面板多放的那条历史记录稍后才退掉
  await expect(page).toHaveURL(review);
  await expect(text).toHaveValue("汉堡的 Nordlicht，改过");
  await page.evaluate(() => history.back());
  await expect(leave).toBeVisible();
  await expect(page).toHaveURL(review);
  await page.waitForTimeout(600); // 面板刚出现时按钮不响应（防连点）
  await leave.getByRole("button", { name: "仍然离开" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  // 没有底部导航的页面不出提示，到待处理才出；一秒后还停在待处理。
  await expect(page.getByText("已存到手机，可以接待下一位了。")).toBeVisible();
  await page.waitForTimeout(1000);
  await expect(page).toHaveURL(/\/inbox$/);
});

test("同组后到的名片：默认选中同一位客户，点“确认归属”才提交", async ({ page }) => {
  const LEAD = "1ead0000-0000-4000-8000-000000000018";
  const card = {
    id: "a0000000-0000-4000-8000-000000000001",
    content: CARD_TEXT,
    original_content: CARD_TEXT,
    capture_kind: "card",
    capture_group_id: "9a000000-0000-4000-8000-000000000001",
    captured_at: "2026-03-12T09:15:00Z",
    created_by: USER_ID,
    is_mine: true,
    resolution: "needs_selection",
    suggested_customer: {
      lead_id: LEAD,
      company: "Nordlicht Haushalt GmbH",
      contact_name: "Lena Vogt",
      captured_at: "2026-03-12T09:14:00Z",
      capture_kind: "voice",
    },
  };
  const state = backend({ review: [card] });
  await open(page, state, "/inbox");
  await page
    .getByRole("main")
    .getByRole("link", { name: /Lena Vogt/ })
    .click();
  await expect(
    page.getByText("这张名片和 10:14 的录音是一起拍的，默认补充给 Lena Vogt。"),
  ).toBeVisible();
  await expect(page.getByRole("radio", { name: /补充给 Lena Vogt/ })).toBeChecked();
  await expect(page.getByRole("button", { name: "换一位" })).toBeVisible();
  expect(state.reviews).toHaveLength(0);
  await shoot(page, "16-late-half");
  await page.getByRole("button", { name: "确认归属" }).click();
  await expect.poll(() => state.reviews.length).toBe(1);
  expect(state.reviews[0]).toMatchObject({
    target: "existing",
    records: [{ message_id: card.id, content: CARD_TEXT }],
  });
  expect(JSON.stringify(state.reviews[0])).toContain(LEAD);
});

function denyMicrophone(page: Page) {
  return page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException("denied", "NotAllowedError");
    };
  });
}

const MIC_DENIED = [
  ["能拍名片", undefined, "可以先打字或拍名片。"],
  ["没有配置名片识别", null, "可以先打字。"],
] as const;

for (const [name, card, text] of MIC_DENIED)
  test(`浏览器不让用麦克风，${name}：横幅写“${text}”`, async ({ page }) => {
    await denyMicrophone(page);
    await open(page, card === null ? backend({ card }) : backend());
    await page.getByRole("button", { name: /说一位客户/ }).click();
    await page.getByRole("button", { name: "知道了，开始录音" }).click();
    const banner = page.getByRole("alert").filter({ hasText: "麦克风未授权" });
    await expect(banner).toContainText(`浏览器不让用麦克风。${text}要录音，`);
    await expect(page.getByRole("button", { name: /拍名片/ })).toHaveCount(card === null ? 0 : 1);
    if (card !== null) await shoot(page, "17-mic-denied");
  });

for (const [name, card, text] of MIC_DENIED)
  test(`客户页“补充一条”，浏览器不让用麦克风，${name}：写“${text}”`, async ({ page }) => {
    await denyMicrophone(page);
    await open(
      page,
      backend(card === null ? { card, lead: LEAD } : { lead: LEAD }),
      `/leads/${LEAD.id}`,
    );
    await page.getByRole("button", { name: "录音", exact: true }).click();
    await page.getByRole("button", { name: "知道了，开始录音" }).click();
    const line = page.getByRole("alert").filter({ hasText: "浏览器不让用麦克风" });
    await expect(line).toHaveText(
      `浏览器不让用麦克风。${text}要录音，请在浏览器的网站设置里允许使用麦克风。`,
    );
    await expect(page.getByRole("button", { name: "拍名片" })).toHaveCount(card === null ? 0 : 1);
    if (card === null) return;
    await line.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await shoot(page, "18-append-mic-denied");
  });

test("识别收到 429：照片留着，写“稍后会自动再试”，标签“在手机上”，不算失败；放行后识别成功", async ({
  page,
}) => {
  const state = backend({ recognition: { limited: 600 } });
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await expect(
    status(page).filter({ hasText: "暂时识别不了，稍后会自动再试。照片还在手机上。" }),
  ).toBeVisible();
  await expect(page.getByAltText("名片照片")).toBeVisible();
  await shoot(page, "19-rate-limited");
  await page.getByRole("link", { name: /待处理/ }).click();
  await expect(page.getByRole("main").getByText(/未命名客户 · 名片|识别失败|需要重试/)).toHaveCount(
    0,
  );
  await page.getByRole("link", { name: "记录", exact: true }).click();
  await page.getByRole("button", { name: /1 条未上传/ }).click();
  const panel = page.getByRole("dialog", { name: "还有 1 条在这台手机上" });
  await expect(panel.getByText("在手机上", { exact: true })).toBeVisible();
  await expect(panel.getByText(/失败|无法上传/)).toHaveCount(0);
  expect(state.photos).toHaveLength(1);
  state.recognition = { text: CARD_TEXT };
  await panel.getByRole("button", { name: "立即同步" }).click();
  await expect.poll(() => state.submits.length).toBe(1);
  await expect(panel).toBeHidden();
  expect(state.photos).toHaveLength(2);
});

test("等 429 的时候点“重新识别”：不发请求，还是原来那一条失败", async ({ page }) => {
  const state = backend({ recognition: { code: "CARD_RECOGNITION_NOT_CONFIGURED" } });
  await open(page, state);
  await openSheet(page);
  await takePhoto(page);
  await expect(status(page).filter({ hasText: "名片识别暂时用不了，请稍后再试。" })).toBeVisible();
  await page.getByRole("link", { name: /待处理/ }).click();
  const main = page.getByRole("main");
  const retry = main.getByRole("button", { name: "重新识别" });
  state.recognition = { limited: 600 };
  // 第一次真的发出去，得到 429；第二次还在等，不发。
  await retry.click();
  await expect.poll(() => state.photos.length).toBe(2);
  await expect(main.getByText("识别失败")).toBeVisible();
  await retry.click();
  await expect(main.getByText("识别失败")).toBeVisible();
  await expect(main.getByText(/名片识别暂时用不了，请稍后再试。/)).toBeVisible();
  await expect(retry).toHaveCount(1);
  await page.waitForTimeout(500); // 给不该发出的请求留时间
  expect(state.photos).toHaveLength(2);
  expect(state.submits).toHaveLength(0);
});

import { expect, test, type Page, type Route } from "./support/test";
import path from "node:path";
import { FAIR, json, stub, USER_ID } from "./support/shell-stub";

/*
 * 首页三个数字和“待处理”角标马上更新（EA-FIX-01；走查 EA-UX-WALK-01 第 1、2 条）。
 * 用 playwright.ea08.config.ts 运行。后端是替身，数字由它“入库”的内容算出来；IndexedDB 和定时器是浏览器
 * 真实的（只有日期固定），所以每条都要在远小于 60 秒内看到新数字。SCREENSHOTS=1 时截图。
 */
const DIR = path.resolve(__dirname, "../../../docs/ux/screenshots/ea-fix-01");
const FAIR_B = "e1a0c0de-0000-4000-8000-00000000000b";
const NAME_A = "法兰克福春季家居展";
const NAME_B = "科隆五金展";
/** 服务器回答以后数字最多晚多久（QA 的通过标准）。没有这次修改时要 60 秒。 */
const SOON = 3_000;
/** 打开页面、断网打开以后恢复。 */
const OPEN = 6_000;

type Counts = { recorded_today: number; needs_action: number; confirmed: number };
type Server = {
  counts: Record<string, Counts>;
  rows: Map<string, string>;
  leads: string[];
  down: boolean;
  uploadStatus: number;
  /** 每条上传服务器要多久才回答。 */
  uploadMs: number;
  /** 每次读数字：哪个展会、什么时候。 */
  reads: { fair: string; at: number }[];
  /** 给了就先等它，再按**请求到达时**的数字回答。 */
  hold: Record<string, Promise<void> | undefined>;
};

const REVIEW = "a0000000-0000-4000-8000-000000000001";
const leadId = (n: number) => `1ead0000-0000-4000-8000-00000000000${n}`;
const exhibition = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: "2026-03-14",
  default_owner_name: null,
  can_edit: true,
});
const FIELDS = {
  company: "Nordlicht GmbH",
  contact_name: "Lena Vogt",
  country: null,
  city: null,
  contact_details: null,
  business_type: null,
  product: null,
  requirements: null,
  quantity: null,
  moq: null,
  target_price: null,
  delivery_requirement: null,
  next_action: null,
  owner_name: null,
  follow_up_date: null,
  follow_up_date_raw: null,
  notes: null,
};

function leadBody(id: string) {
  const n = id.slice(-1);
  return {
    id,
    exhibition_id: FAIR,
    exhibition_name: NAME_A,
    exhibition_timezone: "Europe/Berlin",
    conversation_id: "c0000000-0000-4000-8000-0000000000bb",
    version: 0,
    confirmed_data: null,
    recorder_name: "王小雨",
    first_captured_at: "2026-03-12T09:14:00Z",
    can_delete: true,
    draft: {
      id: `d0000000-0000-4000-8000-00000000000${n}`,
      revision: 1,
      base_version: 0,
      status: "pending",
      candidate_data: FIELDS,
      ai_candidate_data: FIELDS,
      included_message_ids: [`b0000000-0000-4000-8000-00000000000${n}`],
      can_edit: true,
      can_confirm: true,
      confirmer_name: "王小雨",
      updated_by_name: null,
      updated_at: null,
      split_prompt: null,
    },
    older_messages_before: null,
    messages: [
      {
        id: `b0000000-0000-4000-8000-00000000000${n}`,
        client_message_id: `c0000000-0000-4000-8000-00000000000${n}`,
        content: "Lena，要竹制砧板",
        recorded_at: "2026-03-12T09:14:00Z",
        captured_at: "2026-03-12T09:14:00Z",
        captured_at_corrected: false,
        created_by_name: "王小雨",
        sequence: 1,
        can_delete: true,
        processing_state: "processed",
        delete_effect: "discard",
      },
    ],
    processing: {
      state: "idle",
      count: 0,
      run_id: null,
      error_code: null,
      failure_kind: null,
      has_pending_draft: true,
    },
  };
}

function pendingBody(server: Server, fair: string) {
  const here = fair === FAIR;
  return {
    retry: [],
    review:
      here && server.rows.has(REVIEW)
        ? [
            {
              id: REVIEW,
              content: server.rows.get(REVIEW),
              original_content: server.rows.get(REVIEW),
              capture_kind: "text",
              captured_at: "2026-03-12T08:58:00Z",
              created_by: USER_ID,
              created_by_name: "王小雨",
              is_mine: true,
              resolution: "needs_selection",
            },
          ]
        : [],
    confirm: here
      ? server.leads.map((id) => ({
          draft_id: `d0000000-0000-4000-8000-00000000000${id.slice(-1)}`,
          lead_id: id,
          contact_name: `客户${id.slice(-1)}`,
          company: null,
          created_at: "2026-03-12T09:14:00Z",
        }))
      : [],
    processing: [],
    notes_count: 0,
    needs_action: server.counts[fair].needs_action,
    exhibition_timezone: "Europe/Berlin",
  };
}

async function start(page: Page, counts: Partial<Counts> = {}): Promise<Server> {
  const server: Server = {
    counts: {
      [FAIR]: { recorded_today: 0, needs_action: 0, confirmed: 0, ...counts },
      [FAIR_B]: { recorded_today: 1, needs_action: 2, confirmed: 3 },
    },
    rows: new Map(),
    leads: [],
    down: false,
    uploadStatus: 201,
    uploadMs: 0,
    reads: [],
    hold: {},
  };
  await stub(page, async (route: Route, method, p) => {
    if (server.down) return route.abort("internetdisconnected");
    const part = p.split("/");
    if (p === "/exhibitions")
      return json(route, {
        items: [exhibition(FAIR, NAME_A), exhibition(FAIR_B, NAME_B)],
        next_offset: null,
      });
    if (/^\/exhibitions\/[^/]+\/summary$/.test(p)) {
      const body = { ...server.counts[part[2]] };
      server.reads.push({ fair: part[2], at: Date.now() });
      await server.hold[part[2]];
      return json(route, body);
    }
    if (p === "/me/pending")
      return json(
        route,
        pendingBody(server, new URL(route.request().url()).searchParams.get("exhibition_id")!),
      );
    if (/^\/exhibitions\/[^/]+\/conversation$/.test(p))
      return json(route, { id: `notes-${part[2]}`, messages: [] });
    if (/^\/exhibitions\/[^/]+\/leads$/.test(p))
      return json(route, { items: [], next_offset: null, exhibition_timezone: "Europe/Berlin" });
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    if (/^\/conversations\/notes-.*\/messages$/.test(p) && method === "POST") {
      if (server.uploadStatus !== 201)
        return route.fulfill({ status: server.uploadStatus, body: "" });
      const body = route.request().postDataJSON();
      await new Promise((resolve) => setTimeout(resolve, server.uploadMs));
      server.rows.set(body.client_message_id, body.content);
      const fair = server.counts[part[2].replace("notes-", "")];
      fair.recorded_today += 1;
      fair.needs_action += 1;
      return json(route, { id: "m1", client_message_id: body.client_message_id }, 201);
    }
    if (p === "/me/pending/review") {
      server.rows.delete(REVIEW);
      server.counts[FAIR].needs_action -= 1;
      return json(route, { records: [] }, 202);
    }
    if (/^\/lead-drafts\/[^/]+\/confirm$/.test(p)) {
      server.leads = server.leads.filter((id) => id.slice(-1) !== part[2].slice(-1));
      server.counts[FAIR].needs_action -= 1;
      server.counts[FAIR].confirmed += 1;
      return json(route, { ...leadBody(leadId(Number(part[2].slice(-1)))), draft: null });
    }
    if (/^\/leads\/[^/]+\/delete-summary$/.test(p))
      return json(route, {
        record_count: 1,
        others_record_count: 0,
        other_recorder_count: 0,
        other_recorders: [],
      });
    if ((/^\/leads\/[^/]+$/.test(p) || /^\/lead-messages\/[^/]+$/.test(p)) && method === "DELETE") {
      server.leads = server.leads.filter((id) => id.slice(-1) !== part[2].slice(-1));
      server.counts[FAIR].needs_action -= 1;
      return route.fulfill({ status: 204, body: "" });
    }
    if (/^\/leads\/[^/]+$/.test(p))
      return server.leads.includes(part[2])
        ? json(route, leadBody(part[2]))
        : json(route, { ...leadBody(part[2]), draft: null, messages: [] });
    return false;
  });
  return server;
}

const pill = (page: Page) => page.locator("button[data-sync]");
const nav = (page: Page) => page.getByRole("navigation", { name: "主导航" });
const inbox = (page: Page) => nav(page).getByRole("link", { name: /待处理/ });

/** 三个数字、“全部待处理”和角标一起看；`null` 是“—”、没有数字、没有角标。 */
async function expectHome(page: Page, numbers: [number, number, number] | null, timeout = SOON) {
  const n = numbers?.[1];
  await expect(page.getByLabel("今天的数字").locator("dd")).toHaveText(
    (numbers ?? ["—", "—", "—"]).map(String),
    { timeout },
  );
  await expect(page.getByRole("link", { name: /^全部待处理/ })).toHaveText(
    numbers ? `全部待处理 ${n}` : "全部待处理",
    { timeout: 1_000 },
  );
  await expectBadge(page, n, 1_000);
}

async function expectBadge(page: Page, n: number | undefined, timeout = SOON) {
  await expect(inbox(page)).toHaveAccessibleName(
    n ? new RegExp(`待处理\\s*，\\s*${n} 条$`) : "待处理",
    {
      timeout,
    },
  );
}

async function typeOne(page: Page, text: string) {
  await page.getByRole("button", { name: /打字记录/ }).click();
  await page.getByLabel("记录内容").fill(text);
  await page.getByRole("button", { name: "存下来" }).click();
  await expect(page.getByLabel("记录内容")).toHaveCount(0);
}

async function switchTo(page: Page, name: string) {
  await page.getByRole("banner").getByRole("button").first().click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: new RegExp(name) })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

async function shoot(page: Page, name: string) {
  if (process.env.SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  for (const viewport of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${DIR}/${name}-${viewport.width}x${viewport.height}.png` });
  }
  if (original) await page.setViewportSize(original);
}

test("有网时连续记 3 位：显示“已全部上传”后数字和角标跟着变成 3，不用重新打开", async ({
  page,
}) => {
  const server = await start(page);
  await page.goto("/record");
  await expectHome(page, [0, 0, 0], OPEN);
  for (const text of ["Marco，竹砧板", "Anna，麻布袋", "Piotr，纸袋"]) await typeOne(page, text);
  await expect(pill(page)).toHaveText("已全部上传", { timeout: SOON });
  await expectHome(page, [3, 3, 0]);
  expect([...server.rows.values()].sort()).toEqual([
    "Anna，麻布袋",
    "Marco，竹砧板",
    "Piotr，纸袋",
  ]);
  await shoot(page, "01-after-3-recordings");
});

test("10 秒内记 5 位：全部入库，读数字不超过 5 次", async ({ page }) => {
  const server = await start(page);
  await page.goto("/record");
  await expectHome(page, [0, 0, 0], OPEN);
  await page.waitForTimeout(500);
  const before = server.reads.length;
  const from = Date.now();
  for (let i = 1; i <= 5; i += 1) await typeOne(page, `客户 ${i}`);
  await expect.poll(() => server.rows.size, { timeout: SOON }).toBe(5);
  expect(Date.now() - from).toBeLessThan(10_000);
  await expectHome(page, [5, 5, 0]);
  await page.waitForTimeout(6_000);
  expect(server.reads.length - before).toBeLessThanOrEqual(5);
});

for (const [each, most] of [
  [300, 4],
  [600, 6],
])
  test(`一次补传 10 条，每条 ${each} 毫秒：读数字不超过 ${most} 次，传完 3 秒内是 10`, async ({
    page,
  }) => {
    const server = await start(page);
    server.uploadMs = each;
    await page.goto("/record");
    await expectHome(page, [0, 0, 0], OPEN);
    server.down = true; // 替身在浏览器断网时也会回答，要一起关掉
    await page.context().setOffline(true);
    for (let i = 1; i <= 10; i += 1) await typeOne(page, `客户 ${i}`);
    await page.waitForTimeout(500);
    const before = server.reads.length;
    server.down = false;
    await page.context().setOffline(false);
    await expect.poll(() => server.rows.size, { timeout: 20_000 }).toBe(10);
    await expectHome(page, [10, 10, 0]);
    await page.waitForTimeout(6_000);
    expect(server.reads.length - before).toBeLessThanOrEqual(most);
  });

test("切换展会：马上变成“—”、角标消失，然后是新展会的，旧展会晚到 5 秒的数字丢弃", async ({
  page,
}) => {
  const server = await start(page, { recorded_today: 9, needs_action: 3, confirmed: 2 });
  await page.goto("/record");
  await expectHome(page, [9, 3, 2], OPEN);
  let answerOld = () => {};
  let answerNew = () => {};
  server.hold[FAIR] = new Promise((resolve) => (answerOld = resolve));
  server.hold[FAIR_B] = new Promise((resolve) => (answerNew = resolve));
  // 旧展会的一次读取还在路上时切换。
  const reads = server.reads.length;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(() => server.reads.length).toBeGreaterThan(reads);
  await expectHome(page, [9, 3, 2], 1_000); // 同一个展会重新读取：数字不闪
  await switchTo(page, NAME_B);
  await expectHome(page, null, 1_000);
  await shoot(page, "02-switching");
  answerNew();
  await expectHome(page, [1, 2, 3], 2_000);
  await page.waitForTimeout(4_000); // 旧展会的回答晚到约 5 秒
  answerOld();
  await page.waitForTimeout(500);
  await expectHome(page, [1, 2, 3], 1_000);
  await shoot(page, "03-after-switch");
});

test("断网打开、记 2 位、恢复联网：补传完数字从“—”变成真的，内容都在", async ({ page }) => {
  const server = await start(page);
  await page.goto("/record");
  await expectHome(page, [0, 0, 0], OPEN);
  server.down = true;
  await page.reload();
  await expect(page.getByRole("button", { name: /打字记录/ })).toBeVisible({ timeout: 20_000 });
  await page.context().setOffline(true);
  await expectHome(page, null);
  await typeOne(page, "Marco，竹砧板");
  await typeOne(page, "Anna，麻布袋");
  server.down = false;
  await page.context().setOffline(false);
  await expect(pill(page)).toHaveText("已全部上传", { timeout: 20_000 });
  await expectHome(page, [2, 2, 0], OPEN);
  expect([...server.rows.values()].sort()).toEqual(["Anna，麻布袋", "Marco，竹砧板"]);
});

/** 手机上放一条“转写失败”：先存一条传不上去的，再在 IndexedDB 里改成那个状态。 */
async function leaveFailedItem(page: Page, server: Server) {
  server.uploadStatus = 503;
  const refused = page.waitForResponse(
    (response) => response.url().endsWith("/messages") && response.status() === 503,
  );
  await page.goto("/record");
  await typeOne(page, "会改成转写失败");
  // 等第一次上传被拒并记下来再改，否则那一次可能赶上后面的 201，真的传上去了。
  await refused;
  await page.waitForTimeout(500);
  await expect(pill(page)).toHaveText("1 条未上传");
  await page.evaluate(
    () =>
      new Promise<void>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("items", "readwrite");
          const items = tx.objectStore("items");
          const all = items.getAll();
          all.onsuccess = () => {
            for (const item of all.result)
              items.put({
                ...item,
                state: "transcribe_failed",
                transcribeFailure: "failed",
                captureKind: "voice",
                durationMs: 4000,
                text: null,
              });
          };
          tx.oncomplete = () => {
            open.result.close();
            resolve();
          };
        };
      }),
  );
  server.uploadStatus = 201;
}

test("手机上有 1 条转写失败：首页和角标都是 5；连续确认两位后都是 3", async ({ page }) => {
  const server = await start(page, { needs_action: 4 });
  server.leads = [1, 2, 3, 4].map(leadId);
  await leaveFailedItem(page, server);
  await page.reload();
  await expectHome(page, [0, 5, 0], OPEN);
  await shoot(page, "04-badge-matches-before");
  await inbox(page).click();
  for (const [n, left] of [
    [1, 4],
    [2, 3],
  ]) {
    await page.getByRole("link", { name: new RegExp(`客户${n}`) }).click();
    await page.getByRole("button", { name: "确认客户资料" }).click();
    await expect(page).toHaveURL(/\/inbox$/);
    await expectBadge(page, left, 2_000);
  }
  await nav(page).getByRole("link", { name: "记录" }).click();
  await expectHome(page, [0, 3, 2], 2_000);
  await shoot(page, "05-badge-matches-after-2-confirmed");
});

test("提交核对、删除客户、删除一条记录：角标马上减 1", async ({ page }) => {
  const server = await start(page, { needs_action: 3 });
  server.rows.set(REVIEW, "Marco，竹砧板");
  server.leads = [leadId(1), leadId(2)];
  await page.goto("/inbox");
  await expectBadge(page, 3, OPEN);

  await page.getByRole("link", { name: /竹砧板/ }).click();
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expectBadge(page, 2, 2_000);

  await page.getByRole("link", { name: /客户1/ }).click();
  await page.getByRole("button", { name: "删除这位客户" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除客户", exact: true }).click();
  await expect(page).toHaveURL(/\/leads$/);
  await expectBadge(page, 1, 2_000);

  await inbox(page).click();
  await page.getByRole("link", { name: /客户2/ }).click();
  const reads = server.reads.length;
  await page.getByRole("button", { name: /删除第 1 条/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除这条记录", exact: true }).click();
  await expect.poll(() => server.reads.length, { timeout: 2_000 }).toBeGreaterThan(reads);
  await page.goBack();
  await expectBadge(page, undefined, 2_000);
});

test("转写失败的改为打字：传上去后数字还是 1，不丢也不重复", async ({ page }) => {
  const server = await start(page);
  await leaveFailedItem(page, server);
  await page.reload();
  await expectHome(page, [0, 1, 0], OPEN);
  await inbox(page).click();
  await page.getByRole("button", { name: "改为打字" }).click();
  await page.getByLabel("记录内容").fill("Marco，竹砧板");
  await page.getByRole("button", { name: "存下来" }).click();
  await expect.poll(() => [...server.rows.values()]).toEqual(["Marco，竹砧板"]);
  await expectBadge(page, 1);
  await nav(page).getByRole("link", { name: "记录" }).click();
  await expectHome(page, [1, 1, 0]);
});

test("核对时选“只是展会笔记”：角标马上减 1", async ({ page }) => {
  const server = await start(page, { needs_action: 1 });
  server.rows.set(REVIEW, "展馆 3 的咖啡不错");
  await page.goto("/inbox");
  await expectBadge(page, 1, OPEN);
  await page.getByRole("link", { name: /咖啡/ }).click();
  await page.getByText("只是展会笔记", { exact: false }).click();
  await page.getByRole("button", { name: "文字没问题，开始整理" }).click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expectBadge(page, undefined);
});

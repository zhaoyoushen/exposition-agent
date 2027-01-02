import { expect, type Page } from "@playwright/test";
import path from "node:path";
import { FAIR, json, NOW, stub, USER_ID, type Handler } from "./shell-stub";

/*
 * “这段录音没存进手机”面板的共用步骤（ea08-write-failed-panel、ea08-recording-holder）。
 * 后端是替身；录音、IndexedDB、历史记录是浏览器真实的。
 */
const NOTES = "c0000000-0000-4000-8000-0000000000aa";
/** 录音时长：停止之前把（冻结的）时钟拨快这么多，所以存下的时长是确定的。 */
export const RECORDED_MS = 42_000;

export const panel = (page: Page) => page.getByRole("alertdialog", { name: "这段录音没存进手机" });

export const setFailWrites = (page: Page, fail: boolean) =>
  page.evaluate((value) => {
    (window as unknown as { failWrites: boolean }).failWrites = value;
  }, fail);

/** 让手机存储可以拒绝写入（`setFailWrites`）。打开页面之前调用。 */
export const breakableStorage = (page: Page) =>
  page.addInitScript(() => {
    const w = window as unknown as { failWrites: boolean; refusedWrites: number };
    w.failWrites = false;
    w.refusedWrites = 0;
    for (const name of ["add", "put"] as const) {
      const original = IDBObjectStore.prototype[name];
      IDBObjectStore.prototype[name] = function (this: IDBObjectStore, ...args: unknown[]) {
        if (w.failWrites && (this.name === "items" || this.name === "chunks")) {
          w.refusedWrites += 1;
          throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
        }
        return (original as (...a: unknown[]) => IDBRequest).apply(this, args);
      } as typeof original;
    }
  });

/**
 * 存储还满着时点“再存一次”，等这一次真的失败、面板又能点了才返回。
 * 只看面板还在不够：正在存的时候它也在。那时就恢复存储，这一次会存成功，面板随之消失，下一次点击没有按钮可点。
 */
export async function saveAgainAndFail(page: Page) {
  const refused = () =>
    page.evaluate(() => (window as unknown as { refusedWrites: number }).refusedWrites);
  const before = await refused();
  const again = panel(page).getByRole("button", { name: "再存一次" });
  await again.click();
  await expect.poll(refused).toBeGreaterThan(before);
  await expect(again).not.toHaveAttribute("aria-busy", "true");
  await expect(panel(page)).toBeVisible();
  // 没存成就不能同时说“已存到手机”。只数一次、不重试：提示几秒后自己消失，重试会等到它没了才通过。
  expect(await page.getByText("已存到手机").count()).toBe(0);
}

export type Uploads = { audio: number[]; submits: Record<string, unknown>[] };

/**
 * 替身后端 + 可以让手机存储拒绝写入的开关。`upload: false`：转写一直 503，内容留在手机上，
 * 用例可以从 IndexedDB 里读出来核对。
 */
export async function prepare(
  page: Page,
  { upload = true, extra }: { upload?: boolean; extra?: Handler } = {},
): Promise<Uploads> {
  const state: Uploads = { audio: [], submits: [] };
  await breakableStorage(page);
  await stub(page, async (route, method, p) => {
    if (extra && (await extra(route, method, p)) !== false) return;
    // 真实的 /me 带 data_flow：回到前台重新读取后它是一个新对象，页面不能因此重新开始录音。
    if (p === "/me")
      return json(route, {
        user_id: USER_ID,
        display_name: "王小雨",
        role: "member",
        membership_epoch: "5e5e0000-0000-4000-8000-000000000001",
        team: { id: "7ea70000-0000-4000-8000-000000000001", name: "展位团队", can_edit: false },
        data_flow: {
          transcription: { recipient: "own_server", name: "", outside_mainland_china: false },
          extraction: {
            recipient: "third_party",
            name: "OpenRouter",
            outside_mainland_china: true,
          },
        },
      });
    if (!upload && p.startsWith("/conversations/"))
      return json(route, { error: { code: "UNAVAILABLE", message: "", retryable: true } }, 503);
    if (p === `/exhibitions/${FAIR}/conversation`) return json(route, { id: NOTES, messages: [] });
    if (p === `/conversations/${NOTES}/transient-transcription`) {
      state.audio.push(route.request().postDataBuffer()?.length ?? 0);
      return json(route, { status: "succeeded", original_text: "Casa Brisa 的 Marco" });
    }
    if (p === `/conversations/${NOTES}/messages` && method === "POST") {
      // 和服务器一样带回这条内容的编号：手机只认得出它才算传成功（EA-CLOUD-06）。
      const body = route.request().postDataJSON();
      state.submits.push(body);
      return json(route, { id: "m1", client_message_id: body.client_message_id }, 201);
    }
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    return false;
  });
  return state;
}

/** 应用内换页面，不经过页面上的链接。 */
export const pushRoute = (page: Page, href: string) =>
  page.evaluate(
    (to) =>
      (window as unknown as { next: { router: { push(href: string): void } } }).next.router.push(
        to,
      ),
    href,
  );

/** 在记录首页开始录音，录到有声音写进来为止。 */
export async function startRecording(page: Page, button = /说一位客户/) {
  await page.getByRole("button", { name: button }).click();
  await page.getByRole("button", { name: "知道了，开始录音" }).click();
  await expect(page.getByRole("button", { name: "说完了" })).toBeEnabled();
  await page.waitForTimeout(1200);
}

/** 从“我的”走到记录首页（历史里有上一页），录一段，写手机存储失败，出现面板。 */
export async function recordUntilWriteFails(
  page: Page,
  options: { upload?: boolean; via?: string[]; extra?: Handler } = {},
): Promise<Uploads> {
  const state = await prepare(page, options);
  await page.goto("/me");
  for (const tab of [...(options.via ?? []), "记录"]) {
    const link = page.getByRole("navigation").getByRole("link", { name: new RegExp(`^${tab}`) });
    await link.click();
    await expect(link).toHaveAttribute("aria-current", "page");
  }
  await startRecording(page);
  await setFailWrites(page, true);
  await page.clock.setFixedTime(NOW.getTime() + RECORDED_MS);
  await page.getByRole("button", { name: "说完了" }).click();
  await expect(panel(page)).toBeVisible();
  // 之后做什么都在十分钟以后：存下的时长和时间不能变成“再存”的时候。
  await page.clock.setFixedTime(NOW.getTime() + 600_000);
  return state;
}

/** 切到别的应用再回来：浏览器自动化没有真的后台，改 `visibilityState` 再发事件，等 /me 重新读完。 */
export async function backgroundAndReturn(page: Page, { offline = false } = {}) {
  const visibility = (state: "hidden" | "visible") =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", { value, configurable: true });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }, state);
  await visibility("hidden");
  await page.waitForTimeout(300);
  const read = offline
    ? Promise.resolve()
    : page.waitForResponse((response) => response.url().endsWith("/api/v1/me"));
  await visibility("visible");
  await read;
  await page.waitForTimeout(700);
}

export const LEAD = "1ead0000-0000-4000-8000-000000000001";
export const LEAD_CONVERSATION = "c0000000-0000-4000-8000-0000000000bb";

/** 一位客户的详情，没有草稿、没有记录。给 `prepare` 的 `extra` 用。 */
export const leadDetail = (patch: Record<string, unknown> = {}) => ({
  id: LEAD,
  exhibition_id: FAIR,
  exhibition_name: "法兰克福春季家居展",
  conversation_id: LEAD_CONVERSATION,
  version: 0,
  confirmed_data: null,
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
  ...patch,
});

/** 手机上的内容，直接从 IndexedDB 读。 */
export const storedItems = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<Record<string, unknown>[]>((resolve, reject) => {
        const open = indexedDB.open("ea-device");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const all = open.result.transaction("items").objectStore("items").getAll();
          all.onsuccess = () => {
            open.result.close();
            resolve(all.result);
          };
          all.onerror = () => reject(all.error);
        };
      }),
  );

const SHOT_DIR = path.resolve(__dirname, "../../../../docs/ux/screenshots/m1-recording-holder");

/** SHELL_SCREENSHOTS=1 时 360×640、390×844 各截一张。 */
export async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  const original = page.viewportSize();
  for (const [width, height] of [
    [360, 640],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOT_DIR, `${name}-${width}x${height}.png`) });
  }
  if (original) await page.setViewportSize(original);
}

/** 像别的标签页换了登录：auth-js 用 BroadcastChannel 通知这一页。`user` 为 null 是登录过期。 */
export const signInAs = (page: Page, user: string | null) =>
  page.evaluate((id) => {
    const w = window as unknown as { original?: string };
    w.original ??= localStorage.getItem("ea-auth-session")!;
    const session = JSON.parse(w.original);
    if (id && id !== "same") session.user.id = id;
    if (id) localStorage.setItem("ea-auth-session", JSON.stringify(session));
    else localStorage.removeItem("ea-auth-session");
    const channel = new BroadcastChannel("ea-auth-session");
    channel.postMessage(
      id ? { event: "SIGNED_IN", session } : { event: "SIGNED_OUT", session: null },
    );
    channel.close();
  }, user);

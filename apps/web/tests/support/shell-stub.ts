import { expect, type Page, type Route } from "@playwright/test";

/*
 * 已登录外壳的替身后端（不需要真实后端和 Supabase）：在浏览器里拦截 /api/v1 和 /auth/v1。
 * 和 processing-states.spec.ts 里的写法相同，抽出来给 EA-18 核对页的用例用。
 * 数据都是虚构的。
 */

export const NOW = new Date("2026-03-12T09:40:00Z");
export const USER_ID = "7d1c0e4a-1111-4a2b-8c3d-000000000001";
export const FAIR = "e1a0c0de-0000-4000-8000-00000000000a";

function fakeJwt(): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400;
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub: USER_ID, exp, role: "authenticated" })}.sig`;
}

export function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}

export function apiError(
  route: Route,
  status: number,
  code: string,
  message: string,
  details?: object,
) {
  return json(route, { error: { code, message, retryable: false, details } }, status);
}

export type Handler = (
  route: Route,
  method: string,
  p: string,
) => Promise<void | false> | void | false;

/** 登录会话 + 外壳需要的固定接口；``handler`` 返回 false 时走默认回答。 */
export async function stub(page: Page, handler: Handler) {
  await page.clock.setFixedTime(NOW);
  const session = {
    access_token: fakeJwt(),
    refresh_token: "shell-refresh",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: Math.floor(NOW.getTime() / 1000) + 10 * 365 * 86400,
    user: { id: USER_ID, aud: "authenticated", role: "authenticated", email: "lena@example.test" },
  };
  await page.addInitScript((value) => {
    localStorage.setItem("sb-127-auth-token", value);
  }, JSON.stringify(session));
  await page.route("http://127.0.0.1:54399/auth/v1/**", (route) =>
    route.fulfill({ status: 200, body: "" }),
  );
  await page.route("**/api/v1/**", async (route) => {
    const method = route.request().method();
    const p = new URL(route.request().url()).pathname.replace("/api/v1", "");
    if ((await handler(route, method, p)) !== false) return;
    if (p === "/me")
      return json(route, {
        user_id: USER_ID,
        display_name: "王小雨",
        role: "member",
        membership_epoch: "5e5e0000-0000-4000-8000-000000000001",
        team: { id: "7ea70000-0000-4000-8000-000000000001", name: "展位团队", can_edit: false },
      });
    if (p === "/profile") return json(route, { name: "王小雨", last_exhibition_id: FAIR });
    if (p === "/exhibitions")
      return json(route, {
        items: [
          {
            id: FAIR,
            name: "法兰克福春季家居展",
            timezone: "Europe/Berlin",
            start_date: "2026-03-11",
            end_date: "2026-03-14",
            default_owner_name: null,
            can_edit: true,
          },
        ],
        next_offset: null,
      });
    return json(route, { error: { code: "NOT_STUBBED", message: `${method} ${p}` } }, 500);
  });
}

/** ``SCREENSHOTS=1`` 时 360×640、390×844 各截一张；``target`` 给出时先滚到它。 */
export async function shoot(
  page: Page,
  dir: string,
  name: string,
  target?: ReturnType<Page["locator"]>,
) {
  if (process.env.SCREENSHOTS !== "1") return;
  const original = page.viewportSize();
  for (const viewport of [
    { width: 360, height: 640 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(viewport);
    if (target) await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${dir}/${name}-${viewport.width}x${viewport.height}.png` });
  }
  if (original) await page.setViewportSize(original);
}

export async function noHorizontalOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

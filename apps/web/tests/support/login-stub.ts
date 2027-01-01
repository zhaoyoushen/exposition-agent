import { expect, type BrowserContext, type Page, type Route } from "@playwright/test";
import path from "node:path";
import { FAIR, json, USER_ID } from "./shell-stub";

/*
 * 登录令牌过期、换不到新的、被拒绝（EA-M1A-04）的替身后端。和 shell-stub 的差别：
 * - 认证服务也能断开、挂住、回 5xx / 429 / 403 网页、明确拒绝，能换到新登录、能用密码登录；
 * - 时钟是真的（auth-js 的重试靠它停下来）；
 * - 装在整个浏览器环境上，两个标签页共用一个后端；登录只在第一次打开时写进手机。
 * 回答按令牌里的账号给，和服务器一样。数据都是虚构的。
 */
export const OTHER_USER = "7d1c0e4a-1111-4a2b-8c3d-0000000000b2";
export const NOTES = "c0000000-0000-4000-8000-0000000000aa";
export const LEAD = "1ead0000-0000-4000-8000-000000000001";
const EPOCH = "5e5e0000-0000-4000-8000-000000000001";

/** `hang`：连接一直不断开也不回答。`refused`：GoTrue 的明确拒绝（400，登录已经不在）。 */
export type Answer = "ok" | "offline" | "hang" | "refused" | "html403" | "429" | 503;

export type LoginBackend = {
  /** 换新登录（`/token?grant_type=refresh_token`）怎么回答。 */
  refresh: Answer;
  /** `refused` 时的错误码：退出、踢下线、删号都是 `refresh_token_not_found`，停用是 `user_banned`。 */
  refusal: string;
  /** 业务接口：正常、断网、或一律 401。 */
  api: "ok" | "offline" | "401";
  /** 换新登录成功时过多久才回答（毫秒）。 */
  refreshMs: number;
  /** 退出请求过多久才回答（毫秒）。 */
  logoutMs: number;
  epoch: string;
  /** 密码登录、换新登录成功后是谁。 */
  passwordUser: string;
  refreshes: number[];
  /** 发到业务接口的请求（方法 + 路径 + 账号）。 */
  calls: string[];
  submits: { user: string | null; id: string; content: string }[];
  /** `/me` 里名片识别的去向；不给就没有“拍名片”。 */
  card?: { recipient: string; name: string; outside_mainland_china: boolean };
  extra?: (route: Route, method: string, p: string) => Promise<void> | false;
};

function token(sub: string, lifetime: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + lifetime;
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({ sub, exp, role: "authenticated" })}.sig`;
}
export function sessionFor(sub: string, lifetime: number) {
  return {
    access_token: token(sub, lifetime),
    refresh_token: `refresh-${sub.slice(-4)}`,
    token_type: "bearer",
    expires_in: lifetime,
    expires_at: Math.floor(Date.now() / 1000) + lifetime,
    user: { id: sub, aud: "authenticated", role: "authenticated", email: "lena@example.test" },
  };
}
const userOf = (authorization = "") => {
  const part = authorization.split(" ")[1]?.split(".")[1];
  return part ? (JSON.parse(Buffer.from(part, "base64url").toString()).sub as string) : null;
};

const fair = {
  id: FAIR,
  name: "法兰克福春季家居展",
  timezone: "Europe/Berlin",
  start_date: "2026-03-11",
  end_date: null,
  default_owner_name: null,
  can_edit: true,
};

export async function installLogin(
  context: BrowserContext,
  values: Partial<LoginBackend> & { lifetime?: number } = {},
): Promise<LoginBackend> {
  const { lifetime = 3600, ...rest } = values;
  const state: LoginBackend = {
    refresh: "ok",
    refusal: "refresh_token_not_found",
    api: "ok",
    refreshMs: 0,
    logoutMs: 0,
    epoch: EPOCH,
    passwordUser: USER_ID,
    refreshes: [],
    calls: [],
    submits: [],
    ...rest,
  };
  await context.addInitScript(
    (value) => {
      if (localStorage.getItem("seeded")) return;
      localStorage.setItem("seeded", "1");
      localStorage.setItem("ea-auth-session", value);
    },
    JSON.stringify(sessionFor(USER_ID, lifetime)),
  );

  await context.route("http://127.0.0.1:54399/auth/v1/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/logout") && state.logoutMs)
      await new Promise((done) => setTimeout(done, state.logoutMs));
    if (url.pathname.endsWith("/logout"))
      return state.refresh === "offline"
        ? route.abort("internetdisconnected")
        : route.fulfill({ status: 204, body: "" });
    if (!url.pathname.endsWith("/token")) return route.fulfill({ status: 200, body: "{}" });
    if (url.searchParams.get("grant_type") === "password")
      return json(route, sessionFor(state.passwordUser, 3600));
    state.refreshes.push(Date.now());
    switch (state.refresh) {
      case "offline":
        return route.abort("internetdisconnected");
      case "hang":
        return new Promise<void>(() => {});
      case "refused":
        return json(route, { code: 400, error_code: state.refusal, msg: "x" }, 400);
      case "html403":
        return route.fulfill({
          status: 403,
          contentType: "text/html",
          body: "<html>Forbidden</html>",
        });
      case "429":
        return route.fulfill({
          status: 429,
          headers: { "retry-after": "4", "access-control-expose-headers": "retry-after" },
          contentType: "application/json",
          body: JSON.stringify({ code: 429, error_code: "over_request_rate_limit", msg: "x" }),
        });
      case 503:
        return route.fulfill({ status: 503, body: "" });
      default:
        await new Promise((done) => setTimeout(done, state.refreshMs));
        return json(route, sessionFor(state.passwordUser, 3600));
    }
  });

  await context.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const method = request.method();
    const p = new URL(request.url()).pathname.replace("/api/v1", "");
    const user = userOf(request.headers()["authorization"]);
    state.calls.push(`${method} ${p} ${user}`);
    if (state.api === "offline") return route.abort("internetdisconnected");
    if (state.api === "401")
      return json(route, { error: { code: "UNAUTHORIZED", message: "x", retryable: false } }, 401);
    if (state.extra && (await state.extra(route, method, p)) !== false) return;
    if (p === "/me")
      return json(route, {
        user_id: user,
        display_name: user === OTHER_USER ? "赵敏" : "王小雨",
        role: "admin",
        membership_epoch:
          user === OTHER_USER ? "5e5e0000-0000-4000-8000-0000000000b2" : state.epoch,
        team: {
          id: "7ea70000-0000-4000-8000-000000000001",
          name: user === OTHER_USER ? "赵敏的团队" : "展位团队",
          company_name: "Nordwind",
          company_background: "",
          product_glossary: "",
          can_edit: true,
        },
        data_flow: {
          transcription: { recipient: "own_server", name: "", outside_mainland_china: false },
          extraction: {
            recipient: "third_party",
            name: "OpenRouter",
            outside_mainland_china: true,
          },
          ...(state.card && { card: state.card }),
        },
      });
    if (p === "/profile")
      return json(route, { sender_name: "Amy", email_signature: "", last_exhibition_id: FAIR });
    if (p === "/team")
      return json(route, {
        id: "7ea70000-0000-4000-8000-000000000001",
        name: "展位团队",
        company_name: "Nordwind",
        company_background: "",
        product_glossary: "",
        can_edit: true,
      });
    if (p === "/exhibitions") return json(route, { items: [fair], next_offset: null });
    if (p === `/exhibitions/${FAIR}`) return json(route, fair);
    if (p === `/exhibitions/${FAIR}/conversation`) return json(route, { id: NOTES, messages: [] });
    if (p === `/conversations/${NOTES}/transient-transcription`)
      return json(route, { status: "succeeded", original_text: "Casa Brisa 的 Marco" });
    if (p === "/me/pending")
      return json(route, {
        retry: [],
        review: [],
        confirm: [],
        processing: [],
        notes_count: 0,
        needs_action: 0,
        exhibition_timezone: "Europe/Berlin",
      });
    if (p === "/sync/receipts") return json(route, { accepted: [] });
    if (p === `/conversations/${NOTES}/messages` && method === "POST") {
      const body = request.postDataJSON() as { client_message_id: string; content: string };
      state.submits.push({ user, id: body.client_message_id, content: body.content });
      if (request.headers()["x-membership-epoch"] !== state.epoch)
        return json(
          route,
          { error: { code: "MEMBERSHIP_EPOCH_MISMATCH", message: "x", retryable: false } },
          409,
        );
      return json(route, { id: "m1", client_message_id: body.client_message_id }, 201);
    }
    return json(route, { error: { code: "NOT_STUBBED", message: p, retryable: false } }, 500);
  });
  return state;
}

/** 断网：认证和业务都连不上。 */
export function goOffline(state: LoginBackend, how: Answer = "offline") {
  state.refresh = how;
  state.api = "offline";
}

/** 手机上存着的登录改成已经过期（像隔了一小时再打开）。在页面里改，下次打开生效。 */
export const expireStored = (page: Page) =>
  page.evaluate(() => {
    const session = JSON.parse(localStorage.getItem("ea-auth-session")!);
    session.expires_at = Math.floor(Date.now() / 1000) - 60;
    localStorage.setItem("ea-auth-session", JSON.stringify(session));
  });

export const hasLogin = (page: Page) =>
  page.evaluate(() => localStorage.getItem("ea-auth-session") !== null);

export const record = (page: Page) => page.getByRole("button", { name: /打字记录/ });
export const pill = (page: Page) => page.locator("button[data-sync]");

export async function type(page: Page, text: string) {
  await record(page).click();
  await page.getByLabel("记录内容").fill(text);
}
export async function save(page: Page) {
  await page.getByRole("button", { name: "存下来" }).click();
}

/** 登录页上用密码登录。 */
export async function logIn(page: Page) {
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("邮箱").fill("lena@example.test");
  await page.getByLabel("密码").fill("S3cret-pass-word");
  await page.getByRole("button", { name: "登录", exact: true }).click();
}

const SHOT_DIR = path.resolve(__dirname, "../../../../docs/ux/screenshots/ea-m1a-04");

/** SHELL_SCREENSHOTS=1 时 360×640、390×844 各截一张。 */
export async function shoot(page: Page, name: string) {
  if (!process.env.SHELL_SCREENSHOTS) return;
  const original = page.viewportSize();
  for (const [width, height] of [
    [360, 640],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOT_DIR, `${name}-${width}x${height}.png`) });
  }
  if (original) await page.setViewportSize(original);
}

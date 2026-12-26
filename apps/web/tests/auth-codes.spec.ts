import { createClient } from "@supabase/supabase-js";
import { expect, test, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  codeHeading,
  codeMails,
  confirmFromLogin,
  createUser,
  enterCode,
  failWith,
  navigationHistory,
  requireLocalStack,
  signInToRecord,
  stackStatus,
  submitCode,
  submitLogin,
  testEmail,
  testPassword,
} from "./support/invite-stack";

/**
 * 邮件验证码（EA-SEC-06）：真实 Supabase Auth + Mailpit。
 *
 * 前半部分直接用 supabase-js 核对 Auth 服务的行为（页面的状态和文案依赖这些事实）：用哪种 type、
 * 验证码错误和过期的回答、重新发送后旧码失效、没注册的邮箱得到什么回答。升级 supabase-js 或 CLI
 * 时，如果这些行为变了，这里先失败。后半部分在页面上走完注册和找回密码，并核对地址栏、浏览历史、
 * 请求地址里从头到尾没有能用的登录凭证。
 *
 * 本机栈没有设 GoTrue 的客户端地址请求头，所以按地址的次数限制（429）在这里不会出现，
 * “尝试次数过多”只能用替身回答测。
 */
requireLocalStack();

const URL_KEY = "ea-auth-session";
const invalidCode = { status: 403, code: "otp_expired" };

/** 与 lib/supabase.ts 相同的设置，会话只在内存里；每次调用相当于一个新浏览器。 */
function authClient() {
  const s = stackStatus();
  const memory = new Map<string, string>();
  return createClient(s.API_URL, s.PUBLISHABLE_KEY ?? s.ANON_KEY, {
    auth: {
      flowType: "pkce",
      detectSessionInUrl: false,
      autoRefreshToken: false,
      storageKey: URL_KEY,
      storage: {
        getItem: (key) => memory.get(key) ?? null,
        setItem: (key, value) => void memory.set(key, value),
        removeItem: (key) => void memory.delete(key),
      },
    },
  }).auth;
}

async function signUp(label: string) {
  const auth = authClient();
  const email = testEmail(label);
  const password = testPassword();
  const { data, error } = await auth.signUp({ email, password });
  expect(error).toBeNull();
  expect(data.session).toBeNull();
  const [mail] = await codeMails(email, 1);
  return { auth, email, password, mail };
}

const wrong = (code: string) => (code === "000000" ? "000001" : "000000");

function ageCode(email: string, kind: "confirmation" | "recovery", seconds: number) {
  execFileSync("python", ["tests/age_auth_code.py", email, kind, String(seconds)], {
    cwd: path.resolve(__dirname, "../../../backend"),
    stdio: ["ignore", "inherit", "inherit"],
  });
}

/** 本机 max_frequency 是 1 秒：等过这段时间才能给同一个邮箱再发一封。 */
const waitForResend = () => new Promise((resolve) => setTimeout(resolve, 1_200));

test("注册：邮件只有验证码没有链接；错的码不行，对的码登录，用过就失效", async () => {
  const { auth, email, mail } = await signUp("code-signup");
  expect(mail.html).not.toMatch(/href|https?:|\/auth\/v1\/verify/i);
  expect(mail.html.match(/\d{6}/g)).toEqual([mail.code]);

  const bad = await auth.verifyOtp({ email, token: wrong(mail.code), type: "signup" });
  expect(bad.error).toMatchObject(invalidCode);
  const good = await auth.verifyOtp({ email, token: mail.code, type: "signup" });
  expect(good.error).toBeNull();
  expect(good.data.session?.user.email).toBe(email);
  const again = await authClient().verifyOtp({ email, token: mail.code, type: "signup" });
  expect(again.error).toMatchObject(invalidCode);
});

test("验证码 10 分钟有效：过期和填错得到同一个回答", async () => {
  const { auth, email, mail } = await signUp("code-expired");
  ageCode(email, "confirmation", 601);
  const late = await auth.verifyOtp({ email, token: mail.code, type: "signup" });
  expect(late.error).toMatchObject(invalidCode);
  ageCode(email, "confirmation", 570);
  const inTime = await auth.verifyOtp({ email, token: mail.code, type: "signup" });
  expect(inTime.error).toBeNull();
});

test("重新发送后，前一封的验证码失效", async () => {
  const { auth, email, mail } = await signUp("code-resend");
  await waitForResend();
  expect((await auth.resend({ type: "signup", email })).error).toBeNull();
  const [latest] = await codeMails(email, 2);
  // 两次随机到同一个码的概率是百万分之一；撞上时这条用例说明不了问题。
  expect(latest.code).not.toBe(mail.code);
  const old = await auth.verifyOtp({ email, token: mail.code, type: "signup" });
  expect(old.error).toMatchObject(invalidCode);
  const fresh = await auth.verifyOtp({ email, token: latest.code, type: "signup" });
  expect(fresh.error).toBeNull();
});

test("找回密码：验证码登录，改密码后仍登录，旧密码失效；过期的码不行", async ({ request }) => {
  const user = await createUser(request, "code-recovery");
  const auth = authClient();
  expect((await auth.resetPasswordForEmail(user.email)).error).toBeNull();
  const [mail] = await codeMails(user.email, 1);
  expect(mail.html).not.toMatch(/href|https?:|\/auth\/v1\/verify/i);
  ageCode(user.email, "recovery", 601);
  const late = await auth.verifyOtp({ email: user.email, token: mail.code, type: "recovery" });
  expect(late.error).toMatchObject(invalidCode);
  ageCode(user.email, "recovery", 570);
  const ok = await auth.verifyOtp({ email: user.email, token: mail.code, type: "recovery" });
  expect(ok.error).toBeNull();

  const password = testPassword("Bb2!");
  expect((await auth.updateUser({ password })).error).toBeNull();
  expect((await auth.getUser()).data.user?.email).toBe(user.email);
  const oldLogin = await authClient().signInWithPassword({
    email: user.email,
    password: user.password,
  });
  expect(oldLogin.error).toMatchObject({ code: "invalid_credentials" });
  const newLogin = await authClient().signInWithPassword({ email: user.email, password });
  expect(newLogin.error).toBeNull();
});

test("找回密码：没注册的邮箱第一次得到同样的回答，马上再发时不同", async ({ request }) => {
  const user = await createUser(request, "code-enumeration");
  const auth = authClient();
  const unknown = testEmail("code-nobody");
  expect(await auth.resetPasswordForEmail(user.email)).toEqual(
    await auth.resetPasswordForEmail(unknown),
  );
  // 已注册的邮箱在 max_frequency 之内再发会得到 429，没注册的仍是成功：直接显示这个错误就等于
  // 告诉别人邮箱注册过。页面必须把找回密码的这个 429 当作“已发送”处理。
  const repeated = await auth.resetPasswordForEmail(user.email);
  expect(repeated.error).toMatchObject({ status: 429, code: "over_email_send_rate_limit" });
  expect((await auth.resetPasswordForEmail(unknown)).error).toBeNull();
  // 提交验证码时两者的回答相同。
  for (const email of [user.email, unknown]) {
    const result = await auth.verifyOtp({ email, token: "000000", type: "recovery" });
    expect(result.error).toMatchObject(invalidCode);
  }
});

for (const address of ["fragment", "code"] as const)
  test(`打开 /auth/callback 带登录凭证（${address}）：不会登录`, async ({ page, request }) => {
    const auth = authClient();
    const user = await createUser(request, `code-callback-${address}`);
    const { data } = await auth.signInWithPassword({ email: user.email, password: user.password });
    const session = data.session!;
    const authCalls: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/auth/v1/")) authCalls.push(r.url());
    });
    if (address === "code") {
      // 有 verifier 时 auth-js 才会把 ?code= 当成 PKCE 回调。
      await page.goto("/login");
      await page.evaluate(
        (key) => localStorage.setItem(key, '"verifier"'),
        `${URL_KEY}-code-verifier`,
      );
    }
    await page.goto(
      address === "code"
        ? "/auth/callback?code=00000000-0000-4000-8000-000000000000"
        : `/auth/callback#access_token=${session.access_token}&refresh_token=${session.refresh_token}` +
            "&expires_in=3600&token_type=bearer&type=signup",
    );
    // 认证状态读完之后，页面仍在原地、没有会话，也没有拿地址里的凭证去问 Auth 服务。
    await expect(page.getByText("正在确认并进入工作区…")).toHaveCount(0);
    expect(new URL(page.url()).pathname).toBe("/auth/callback");
    expect(await page.evaluate((key) => localStorage.getItem(key), URL_KEY)).toBeNull();
    // 片段里的会话在服务器上结束（只发一次退出）；?code= 不是令牌，什么都不发。
    const authUrl = `${stackStatus().API_URL}/auth/v1`;
    await expect
      .poll(() => authCalls)
      .toEqual(address === "code" ? [] : [`${authUrl}/logout?scope=local`]);
    if (address === "fragment")
      await expect
        .poll(
          async () =>
            (await authClient().refreshSession({ refresh_token: session.refresh_token })).error
              ?.code,
        )
        .toBe("refresh_token_not_found");
  });

const RECOVERY_MARK = "recovery-verified";
const WRONG_TEXT = "验证码不对，或者已经过期。请核对最新一封邮件，或重新发送。";

/** 记录主框架到过的每个地址和发出的每个请求地址（含 Referer）。 */
function watchAddresses(page: Page) {
  const seen: string[] = [];
  page.on("framenavigated", (frame) => frame === page.mainFrame() && seen.push(frame.url()));
  page.on("request", (r) => seen.push(r.url(), r.headers()["referer"] ?? ""));
  return seen;
}

/** 地址和历史里没有任何一个能用的凭证：验证码、密码、会话的两个 token、PKCE verifier。 */
async function expectNoCredentialInAddresses(page: Page, seen: string[], secrets: string[]) {
  const stored = await page.evaluate(
    (key) =>
      Object.entries({ ...localStorage })
        .filter(([name]) => name.startsWith(key))
        .map(([, value]) => value),
    URL_KEY,
  );
  const session = stored.map((v) => JSON.parse(v)).find((v) => v?.access_token);
  expect(session, "signed in").toBeTruthy();
  const all = [...seen, page.url(), ...((await navigationHistory(page)) ?? [])];
  for (const secret of [...secrets, session.access_token, session.refresh_token])
    expect(all.filter((address) => address.includes(secret))).toEqual([]);
  expect(
    all.filter((a) => /[?&#](code|token|token_hash|access_token|refresh_token)=/.test(a)),
  ).toEqual([]);
}

async function register(page: Page, email: string, password: string) {
  await page.goto("/register");
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "注册", exact: true }).click();
  await expect(codeHeading(page)).toBeVisible({ timeout: 30_000 });
}

async function startRecovery(page: Page, email: string) {
  await page.goto("/forgot-password");
  await page.getByLabel("邮箱", { exact: true }).fill(email);
  await page.getByRole("button", { name: "发送验证码" }).click();
  await expect(codeHeading(page)).toBeVisible({ timeout: 30_000 });
}

const signInResult = async (email: string, password: string) =>
  (await authClient().signInWithPassword({ email, password })).error?.code ?? "ok";
const newPasswordField = (page: Page) => page.getByLabel("新密码", { exact: true });

test("页面：注册从头到尾，填错、过期、对的码；地址和历史里没有凭证", async ({ page }) => {
  const seen = watchAddresses(page);
  const email = testEmail("ui-signup");
  const password = testPassword();
  await register(page, email, password);
  const [mail] = await codeMails(email, 1);
  await submitCode(page, wrong(mail.code));
  await expect(page.getByText(WRONG_TEXT)).toBeVisible();
  ageCode(email, "confirmation", 601);
  const late = page.waitForResponse("**/auth/v1/verify*");
  await submitCode(page, mail.code);
  expect((await late).status()).toBe(403);
  await expect(page.getByText(WRONG_TEXT)).toBeVisible();
  ageCode(email, "confirmation", 570);
  await submitCode(page, mail.code);
  await page.waitForURL(/\/record$/);
  await expectNoCredentialInAddresses(page, seen, [mail.code, password]);
  expect(await signInResult(email, password)).toBe("ok");
});

test("页面：找回密码从头到尾；刷新仍在设置页；改好直接进应用，标记和 verifier 都清掉", async ({
  page,
  request,
}) => {
  const user = await createUser(request, "ui-recovery");
  const seen = watchAddresses(page);
  await startRecovery(page, user.email);
  const [mail] = await codeMails(user.email, 1);
  await submitCode(page, mail.code);
  await page.waitForURL(/\/reset-password$/);
  await expect(newPasswordField(page)).toBeVisible();
  await page.reload();
  await expect(newPasswordField(page)).toBeVisible();
  const password = testPassword("Bb2!");
  await newPasswordField(page).fill(password);
  await page.getByLabel("再输一次新密码").fill(password);
  await page.getByRole("button", { name: "保存新密码" }).click();
  await page.waitForURL(/\/record$/);
  await expect(page.getByText("密码已经改好")).toBeVisible();
  expect(await page.evaluate((key) => sessionStorage.getItem(key), RECOVERY_MARK)).toBeNull();
  await expectNoCredentialInAddresses(page, seen, [mail.code, password]);
  expect(await signInResult(user.email, user.password)).toBe("invalid_credentials");
  expect(await signInResult(user.email, password)).toBe("ok");

  // 改好之后再直接打开：没有表单
  await page.goto("/reset-password");
  await page.waitForURL(/\/record$/);
  await page.goto("/me");
  await page.getByRole("button", { name: "退出登录" }).click();
  await page.waitForURL(/\/login/);
  const left = await page.evaluate(() => Object.keys({ ...localStorage, ...sessionStorage }));
  expect(left.filter((k) => k.startsWith(URL_KEY) || k === RECOVERY_MARK)).toEqual([]);
});

test("页面：重新发送后，前一封的验证码不行，最新一封行", async ({ page, request }) => {
  const user = await createUser(request, "ui-resend");
  await page.clock.install();
  await startRecovery(page, user.email);
  const [first] = await codeMails(user.email, 1);
  await expect(page.getByRole("button", { name: /^重新发送（\d+ 秒后）$/ })).toBeDisabled();
  await waitForResend();
  await page.clock.runFor(61_000);
  await page.getByRole("button", { name: "重新发送", exact: true }).click();
  await expect(page.getByText("已重新发送。")).toBeVisible();
  const [latest] = await codeMails(user.email, 2);
  expect(latest.code).not.toBe(first.code);
  await submitCode(page, first.code);
  await expect(page.getByText(WRONG_TEXT)).toBeVisible();
  await submitCode(page, latest.code);
  await expect(newPasswordField(page)).toBeVisible();
});

test("页面：没注册的邮箱找回密码，看到的和注册过的一样", async ({ page, request }) => {
  const user = await createUser(request, "ui-known");
  const screens: string[] = [];
  for (const email of [user.email, testEmail("ui-nobody")]) {
    await startRecovery(page, email);
    await submitCode(page, "12345");
    screens.push(
      (await page.locator("main").innerText())
        .replaceAll(email, "<email>")
        .replace(/\d+ 秒后/, "N 秒后"),
    );
  }
  expect(screens[1]).toBe(screens[0]);
});

test("页面：尝试太频繁（替身 429）显示黄色横幅，之后对的码仍然能用", async ({ page, request }) => {
  const user = await createUser(request, "ui-429");
  await startRecovery(page, user.email);
  await page.route("**/auth/v1/verify*", (route) =>
    route.fulfill({
      status: 429,
      contentType: "application/json",
      body: JSON.stringify({ code: 429, error_code: "over_request_rate_limit", msg: "x" }),
    }),
  );
  await enterCode(page, user.email);
  await expect(page.getByText("试得太频繁了")).toBeVisible();
  await page.unroute("**/auth/v1/verify*");
  await page.getByRole("button", { name: "下一步" }).click();
  await expect(newPasswordField(page)).toBeVisible();
});

// ---- 注册时“最后一次填的密码就是密码”（架构师 2026-12-25）----

test("同一个没确认的邮箱注册两次（A、B）：Auth 服务自己留着 A", async () => {
  const { auth, email, password: a } = await signUp("twice-api");
  const b = testPassword("Bb2!");
  await waitForResend();
  expect((await auth.signUp({ email, password: b })).error).toBeNull();
  const [mail] = await codeMails(email, 2);
  expect((await auth.verifyOtp({ email, token: mail.code, type: "signup" })).error).toBeNull();
  expect(await signInResult(email, a)).toBe("ok");
  expect(await signInResult(email, b)).toBe("invalid_credentials");
});

test("页面：注册两次（A、B），输入验证码以后 B 能登录、A 不能", async ({ page }) => {
  const { email, password: a } = await signUp("twice-ui");
  const b = testPassword("Bb2!");
  await waitForResend();
  await register(page, email, b);
  await enterCode(page, email, 2);
  await page.waitForURL(/\/record$/);
  expect(await signInResult(email, b)).toBe("ok");
  expect(await signInResult(email, a)).toBe("invalid_credentials");
});

test("页面：验证码对了但密码没设好：说明原因、仍登录着，再试一次成功", async ({ page }) => {
  const { email, password: a } = await signUp("twice-fail");
  const b = testPassword("Bb2!");
  await waitForResend();
  await register(page, email, b);
  await page.route("**/auth/v1/user*", (route) =>
    route.request().method() === "PUT" ? failWith(route, "server") : route.continue(),
  );
  await enterCode(page, email, 2);
  await expect(page.getByRole("heading", { name: "完成注册" })).toBeVisible();
  await expect(page.getByText("邮箱已确认，密码还没设好")).toBeVisible();
  await expect(page.getByRole("button", { name: "先进入应用" })).toBeVisible();
  const session = await page.evaluate((key) => localStorage.getItem(key), URL_KEY);
  expect(JSON.parse(session!).user.email).toBe(email);
  expect(await signInResult(email, a)).toBe("ok");
  await page.unroute("**/auth/v1/user*");
  await page.getByRole("button", { name: "再试一次" }).click();
  await page.waitForURL(/\/record$/);
  expect(await signInResult(email, b)).toBe("ok");
  expect(await signInResult(email, a)).toBe("invalid_credentials");
});

test("页面：没确认就登录 → 发送验证码 → 进入应用", async ({ page }) => {
  const { email, password } = await signUp("ui-unconfirmed");
  await waitForResend();
  await page.goto("/login");
  await confirmFromLogin(page, email, password);
  await page.waitForURL(/\/record$/);
  expect(await signInResult(email, password)).toBe("ok");
});

// ---- 设置新密码页不对“任何已经登录的浏览器”开放 ----

test("直接打开 /reset-password：已登录没有表单，回应用；没登录去找回密码", async ({
  page,
  request,
}) => {
  await page.goto("/reset-password");
  await page.waitForURL(/\/forgot-password$/);
  await signInToRecord(page, await createUser(request, "ui-direct"));
  await page.goto("/reset-password");
  await page.waitForURL(/\/record$/);
  await expect(newPasswordField(page)).toHaveCount(0);
});

test("输对验证码 10 分钟以后：设置新密码页不再显示表单", async ({ page, request }) => {
  const user = await createUser(request, "ui-window");
  await startRecovery(page, user.email);
  await enterCode(page, user.email);
  await expect(newPasswordField(page)).toBeVisible();
  const age = (ms: number) =>
    page.evaluate(
      ([key, by]) => {
        const mark = JSON.parse(sessionStorage.getItem(key as string)!);
        sessionStorage.setItem(
          key as string,
          JSON.stringify({ ...mark, at: mark.at - Number(by) }),
        );
      },
      [RECOVERY_MARK, ms] as const,
    );
  await age(9 * 60_000);
  await page.reload();
  await expect(newPasswordField(page)).toBeVisible();
  await age(60_000);
  await page.reload();
  await page.waitForURL(/\/record$/);
});

for (const suffix of [
  "?code=abc",
  "?token_hash=abc",
  "?error=abc&error_code=otp_expired",
  "#access_token=abc",
])
  test(`旧的找回密码链接（${suffix}）：已登录也只显示说明，参数从地址里去掉`, async ({
    page,
    request,
  }) => {
    await signInToRecord(page, await createUser(request, "ui-old-link"));
    await page.goto(`/reset-password${suffix}`);
    await expect(page.getByRole("heading", { name: "这个链接不再使用" })).toBeVisible();
    await expect(newPasswordField(page)).toHaveCount(0);
    await expect.poll(() => page.url()).toMatch(/\/reset-password$/);
    const history = await navigationHistory(page);
    if (history) expect(history.filter((u) => u.includes("abc"))).toEqual([]);
  });

for (const route of ["/", "/login", "/record", "/auth/callback", "/reset-password"])
  test(`控制台发的链接带着会话回到 ${route}：地址马上干净，不登录，后退也回不去，只退出一次`, async ({
    page,
  }) => {
    const logouts: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/auth/v1/logout"))
        logouts.push(`${r.method()} ${r.headers()["authorization"]}`);
    });
    // 在页面自己的任何代码读地址之前就要干净：DOMContentLoaded 时查，不等页面稳定。
    await page.goto(`${route}#access_token=x&refresh_token=y`, { waitUntil: "domcontentloaded" });
    await expect.poll(() => page.url()).not.toContain("#");
    if (route === "/auth/callback" || route === "/reset-password")
      await expect(page.getByRole("heading", { name: "这个链接不再使用" })).toBeVisible();
    if (route === "/record") await page.waitForURL(/\/login/);
    await expect.poll(() => logouts).toEqual(["POST Bearer x"]);
    expect(await page.evaluate((key) => localStorage.getItem(key), URL_KEY)).toBeNull();
    await page.goto("/register");
    await page.goBack();
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    expect(page.url()).not.toMatch(/access_token|refresh_token/);
    const history = await navigationHistory(page);
    if (history) expect(history.filter((u) => u.includes("_token"))).toEqual([]);
    expect(logouts).toEqual(["POST Bearer x"]);
  });

test("旧的找回密码链接 → 重新获取验证码 → 同一个标签页里能设置新密码", async ({
  page,
  request,
}) => {
  const user = await createUser(request, "ui-old-again");
  await page.goto("/reset-password?token=abc");
  await page.getByRole("link", { name: "重新获取验证码" }).click();
  await page.getByLabel("邮箱", { exact: true }).fill(user.email);
  await page.getByRole("button", { name: "发送验证码" }).click();
  await enterCode(page, user.email);
  await expect(newPasswordField(page)).toBeVisible();
});

test("登录页的“忘记密码”带上邮箱；从邀请来的找回密码改好后回到邀请", async ({ page, request }) => {
  const user = await createUser(request, "ui-next");
  await page.goto("/login?next=/join");
  await page.getByLabel("邮箱", { exact: true }).fill(user.email);
  await page.getByRole("link", { name: "忘记密码" }).click();
  await page.waitForURL(/\/forgot-password\?next=(%2F|\/)join/);
  await expect(page.getByLabel("邮箱", { exact: true })).toHaveValue(user.email);
  await page.getByRole("button", { name: "发送验证码" }).click();
  await enterCode(page, user.email);
  const password = testPassword("Bb2!");
  await newPasswordField(page).fill(password);
  await page.getByLabel("再输一次新密码").fill(password);
  await page.getByRole("button", { name: "保存新密码" }).click();
  await page.waitForURL(/\/join$/);
  await expect(page.getByText("密码已经改好")).toBeVisible();
  await page.context().clearCookies();
  await page.evaluate(() => localStorage.clear());
  await page.goto("/login");
  await submitLogin(page, user.email, password);
  await page.waitForURL(/\/record$/);
});

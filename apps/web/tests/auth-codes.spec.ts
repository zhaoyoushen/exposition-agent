import { createClient } from "@supabase/supabase-js";
import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  codeMails,
  createUser,
  requireLocalStack,
  stackStatus,
  testEmail,
  testPassword,
} from "./support/invite-stack";

/**
 * 邮件验证码（EA-SEC-06）：真实 Supabase Auth + Mailpit。
 *
 * 前半部分直接用 supabase-js 核对 Auth 服务的行为（页面的状态和文案依赖这些事实）：用哪种 type、
 * 验证码错误和过期的回答、重新发送后旧码失效、没注册的邮箱得到什么回答。升级 supabase-js 或 CLI
 * 时，如果这些行为变了，这里先失败。后半部分核对页面不从地址里读登录凭证。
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
    expect(authCalls).toEqual([]);
  });

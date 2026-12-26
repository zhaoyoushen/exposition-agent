import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";
import {
  anonKey,
  mailFor,
  requireLocalStack,
  stackStatus,
  testEmail,
  testPassword,
} from "./support/invite-stack";

/**
 * EA-SEC-03：按仓库配置启动的真实 Supabase 栈上，Data API 关闭，登录不受影响。
 *
 * 由 playwright.invites.config.ts 运行（CI 的 e2e-invites 任务，栈直接用 supabase/config.toml）。
 * 不要对集成测试栈运行：那个栈有意开着 Data API（scripts/test-integration.py）。
 */
requireLocalStack();

test("带 publishable key 的 /rest/v1 和 /graphql/v1 请求都不成功", async ({ request }) => {
  const base = stackStatus().API_URL;
  const headers = { apikey: anonKey() };
  // 对照：同一个网关、同一个 key 能用，失败才说明是 Data API 关了。
  expect((await request.get(`${base}/auth/v1/settings`, { headers })).status()).toBe(200);
  for (const target of ["/rest/v1/", "/rest/v1/alembic_version", "/graphql/v1"]) {
    const response = await request.get(base + target, { headers });
    expect(response.ok(), `GET ${target}: HTTP ${response.status()}`).toBe(false);
  }
  for (const target of ["/rest/v1/rpc/any_function", "/graphql/v1"]) {
    const response = await request.post(base + target, {
      headers,
      data: target === "/graphql/v1" ? { query: "{__typename}" } : {},
    });
    expect(response.ok(), `POST ${target}: HTTP ${response.status()}`).toBe(false);
  }
});

test("上线前用的检查命令在这个栈上通过", () => {
  // 退出码不是 0 时 execFileSync 抛错。需要 `python` 指向后端环境（与 support/cleanup-users.ts 相同）。
  const output = execFileSync(
    "python",
    ["scripts/check-data-api-off.py", "--url", stackStatus().API_URL, "--key", anonKey()],
    { cwd: path.resolve(__dirname, "../../.."), encoding: "utf8" },
  );
  expect(output).toContain("OK: the Data API is off");
});

test("注册、确认邮箱、登录、刷新、退出照常", async ({ request }) => {
  const auth = `${stackStatus().API_URL}/auth/v1`;
  const headers = { apikey: anonKey() };
  const account = { email: testEmail("data-api-off"), password: testPassword() };

  const signUp = await request.post(`${auth}/signup`, { headers, data: account });
  expect(signUp.status()).toBe(200);
  const { link } = await mailFor(request, account.email);
  expect((await request.get(link, { maxRedirects: 0 })).status()).toBe(303);

  const signIn = await request.post(`${auth}/token?grant_type=password`, {
    headers,
    data: account,
  });
  expect(signIn.status()).toBe(200);
  const refresh = (token: string) =>
    request.post(`${auth}/token?grant_type=refresh_token`, {
      headers,
      data: { refresh_token: token },
    });
  const refreshed = await refresh((await signIn.json()).refresh_token);
  expect(refreshed.status()).toBe(200);
  const session = await refreshed.json();

  const signOut = await request.post(`${auth}/logout`, {
    headers: { ...headers, Authorization: `Bearer ${session.access_token}` },
  });
  expect(signOut.status()).toBe(204);
  expect((await refresh(session.refresh_token)).ok()).toBe(false);
});

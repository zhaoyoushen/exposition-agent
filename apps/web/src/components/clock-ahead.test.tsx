/**
 * 手机时钟比服务器快 2 小时（QA D-1，EA-M1A-04）：认证服务给的到期时刻是服务器时间，令牌一到手就算过期，
 * 每次读登录都会换一份新的。换到新令牌不能引起新一轮同步：同步又要读登录，就停不下来。
 *
 * auth-js、登录层、队列、`apiRequest` 都是真的，只换掉 fetch（每个回答 50 毫秒）。次数的上限是同一个文件
 * 在 main（bf54a99）上量到的。
 */
import "fake-indexeddb/auto";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CaptureContext } from "@/lib/local-queue/types";

vi.mock("./device/sync-panel", () => ({ SyncPanel: () => null }));
vi.mock("./device/deletion-notice", () => ({ DeletionNotice: () => null }));

const USER = "user-1";
const AHEAD_S = 2 * 3600;
/** 比第一次退避（5 秒）短，只数打开以后自己发的。 */
const WATCH_MS = 4_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let issued = 0;
function newSession() {
  const exp = Math.round(Date.now() / 1000) - AHEAD_S + 3600;
  const part = (value: object) => btoa(JSON.stringify(value)).replace(/=+$/, "");
  issued += 1;
  return {
    access_token: `${part({ alg: "HS256", typ: "JWT" })}.${part({ sub: USER, exp, n: issued })}.sig`,
    refresh_token: `r${issued}`,
    token_type: "bearer",
    expires_in: 3600,
    expires_at: exp,
    user: { id: USER, aud: "authenticated", email: "test@example.test" },
  };
}

const server = { auth: 200, submit: 200 };
let sent: string[] = [];
/** 服务器收下的，按编号。 */
let stored: string[] = [];
const count = (what: string) => sent.filter((name) => name === what).length;

beforeEach(() => {
  Object.assign(server, { auth: 200, submit: 200 });
  sent = [];
  stored = [];
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "http://127.0.0.1:54399");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "sb_publishable_test");
  localStorage.setItem("ea-auth-session", JSON.stringify(newSession()));
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const what = url.includes("grant_type=refresh_token")
      ? "refresh"
      : url.replace(/.*\/api\/v1/, "");
    sent.push(what.includes("/messages") ? "submit" : what);
    await sleep(50);
    if (what === "refresh")
      return server.auth === 200 ? json(200, newSession()) : json(server.auth, {});
    if (what === "/me")
      return json(200, { user_id: USER, membership_epoch: "epoch-1", team: { id: "team-1" } });
    if (what.startsWith("/exhibitions")) return json(200, { id: "notes-1" });
    if (what === "/sync/receipts") return json(200, { accepted: [] });
    if (!what.includes("/messages")) return json(404, {});
    if (server.submit !== 200) return json(server.submit, {});
    const id = JSON.parse(String(init?.body)).client_message_id as string;
    stored.push(id);
    return json(200, { client_message_id: id });
  });
});
afterEach(async () => {
  cleanup();
  await sleep(200);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  localStorage.clear();
});

/** 存下一条，打开页面。和 `shell-provider.tsx` 一样接：本机账号时 `loginStamp` 是 null。 */
async function openWithOneItem(epoch: string) {
  const { AuthProvider, useAuth } = await import("./auth-provider");
  const { DeviceQueueProvider } = await import("./device/device-queue");
  const store = await import("@/lib/local-queue/store");
  await store.deleteItems(USER, () => true);
  const context: CaptureContext = {
    ownerUserId: USER,
    teamId: "team-1",
    teamName: "展位团队",
    membershipEpoch: epoch,
    exhibitionId: "fair-1",
    exhibitionTimeZone: "Europe/Berlin",
    target: { kind: "inbox" },
  };
  const item = await store.saveText(context, "Marco");
  const base = {
    userId: USER,
    teamId: "team-1",
    teamName: "展位团队",
    epoch: "epoch-1",
    exhibition: { id: "fair-1", timezone: "Europe/Berlin" },
  };
  function Shell() {
    const { session, localUserId } = useAuth();
    if (!session && !localUserId) return null;
    return (
      <DeviceQueueProvider base={base} ownerId={USER} loginStamp={session?.access_token ?? null}>
        <i data-testid={session ? "signed-in" : "local"} />
      </DeviceQueueProvider>
    );
  }
  const view = render(
    <AuthProvider>
      <Shell />
    </AuthProvider>,
  );
  return { id: item.id, view, left: () => store.listItems(USER) };
}

it("一条无法上传：读一次 /me 就停，内容还在", async () => {
  const { id, left } = await openWithOneItem("old-epoch");
  await sleep(WATCH_MS);
  expect(count("/me")).toBe(1);
  expect(count("refresh")).toBeLessThanOrEqual(2);
  expect(await left()).toMatchObject([{ id, blocked: { reason: "epoch_mismatch" } }]);
  expect(stored).toEqual([]);
}, 15_000);

it("提交回 503：试一次就等 5 秒；服务器好了以后自己传一份", async () => {
  server.submit = 503;
  const { id, left } = await openWithOneItem("epoch-1");
  await sleep(WATCH_MS);
  expect(count("submit")).toBe(1);
  expect(count("/me")).toBeLessThanOrEqual(2);
  expect(count("refresh")).toBeLessThanOrEqual(7);
  expect(await left()).toMatchObject([{ id, state: "saved" }]);

  server.submit = 200;
  await waitFor(async () => expect(await left()).toEqual([]), { timeout: 5_000 });
  expect(stored).toEqual([id]);
}, 20_000);

it("打开时换不了登录，之后登录恢复：不用点，自己传一份，传完就停", async () => {
  server.auth = 503;
  const { id, view, left } = await openWithOneItem("epoch-1");
  await view.findByTestId("local", undefined, { timeout: 5_000 });
  expect(await left()).toHaveLength(1);
  expect(count("/me") + count("submit")).toBe(0);

  server.auth = 200;
  await waitFor(async () => expect(await left()).toEqual([]), { timeout: 20_000 });
  expect(stored).toEqual([id]);
  await sleep(300);
  const before = sent.length;
  await sleep(1_500);
  expect(sent.length).toBe(before);
}, 40_000);

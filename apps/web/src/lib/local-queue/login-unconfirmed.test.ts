/**
 * 登录还没恢复时的本机队列（EA-M1A-04，草案 2.4，架构师审草案第 1、7 点）：
 * 手机上存着登录、这时换不了新的，请求都没有发出（`SESSION_UNREACHABLE`）。
 * IndexedDB 用 fake-indexeddb，时钟、网络、当前账号全部注入。
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "vitest";
import { resetDatabaseForTests } from "./db";
import { getItem, listDeleted, listItems, saveRecording, saveText } from "./store";
import { classify, SyncEngine, type SyncApi, type SyncError } from "./sync";
import { DAY_MS } from "./time";
import type { CaptureContext, ItemTarget } from "./types";

const T0 = Date.parse("2026-03-05T15:20:00Z");
const ALICE = "alice";
const BOB = "bob";
const UNREACHABLE: SyncError = { status: 0, code: "SESSION_UNREACHABLE", noVerdict: true };

const context = (owner = ALICE, target: ItemTarget = { kind: "inbox" }): CaptureContext => ({
  ownerUserId: owner,
  teamId: "team-a",
  teamName: "展位团队",
  membershipEpoch: "e1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target,
});
const LEAD: ItemTarget = {
  kind: "lead",
  leadId: "lead-1",
  conversationId: "conv-1",
  leadName: "Lena",
};

type Step = "me" | "notes" | "transcribe" | "submit" | "receipts";

function setup({ unconfirmed = false } = {}) {
  const clock = { now: T0 };
  /** 这几步抛出的错误；登录换不了新的时 `currentAccount` 也读不到账号。 */
  const fails: Partial<Record<Step, SyncError>> = {};
  const state = { account: ALICE as string | null, unconfirmed };
  const stored = new Map<string, string>();
  const calls: Step[] = [];
  const step = (name: Step) => {
    calls.push(name);
    if (fails[name]) throw fails[name];
  };
  const api: SyncApi = {
    me: async (owner) => {
      step("me");
      return { userId: owner, epoch: "e1", teamId: "team-a" };
    },
    notesConversation: async () => {
      step("notes");
      return "notes-1";
    },
    transcribe: async () => {
      step("transcribe");
      return "转写文字";
    },
    recognizeCard: async () => "名片",
    submit: async (_conversation, body) => {
      step("submit");
      expect(stored.has(body.client_message_id)).toBe(false);
      stored.set(body.client_message_id, body.content);
    },
    receipts: async (ids) => {
      step("receipts");
      return ids.filter((id) => stored.has(id));
    },
  };
  const sync = new SyncEngine({
    api,
    sessionUser: () => ALICE,
    currentAccount: async () => state.account,
    loginUnconfirmed: () => state.unconfirmed,
    now: () => clock.now,
  });
  return { sync, api, clock, fails, state, stored, calls };
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  await resetDatabaseForTests();
});

it("SESSION_UNREACHABLE 归为 auth：这一轮结束", () => {
  expect(classify(UNREACHABLE)).toBe("auth");
});

describe("没到期的：内容原样，不算失败次数，恢复后正好传一次", () => {
  it.each<[Step, boolean]>([
    ["me", false],
    ["notes", false],
    ["transcribe", true],
    ["submit", false],
  ])("停在 %s", async (where, voice) => {
    const { sync, fails, state, stored } = setup();
    const item = voice
      ? await saveRecording(context(), new Blob(["abc"], { type: "audio/webm" }), 3000, T0)
      : await saveText(context(), "Marco", T0);
    fails[where] = UNREACHABLE;
    state.account = null;
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({
      state: "saved",
      blocked: null,
      maybeSent: false,
      attempts: 0,
    });
    expect(stored.size).toBe(0);
    expect(sync.nextRetryAt()).toBeNull();

    delete fails[where];
    state.account = ALICE;
    await sync.run();
    expect(stored.size).toBe(1);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("提交已经发出、只是查回执时遇到：保留“可能已发出”，恢复后先查回执，不重发", async () => {
    const { sync, api, fails, state, stored, calls } = setup();
    const item = await saveText(context(), "Marco", T0);
    const submit = api.submit;
    api.submit = async (...args) => {
      await submit(...args);
      throw { status: 0, code: "NETWORK" } satisfies SyncError; // 到了服务器，回应没传回来
    };
    fails.receipts = UNREACHABLE;
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({ maybeSent: true, attempts: 0 });

    delete fails.receipts;
    state.account = ALICE;
    await sync.run();
    expect(calls.filter((name) => name === "submit")).toHaveLength(1);
    expect([...stored.values()]).toEqual(["Marco"]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("404 以后分辨展会还是客户被删时遇到：不标“被删除”", async () => {
    const { sync, fails } = setup();
    const item = await saveText(context(ALICE, LEAD), "补充", T0);
    fails.submit = { status: 404 };
    fails.notes = UNREACHABLE;
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({
      state: "saved",
      rejectReason: null,
      maybeSent: false,
      attempts: 0,
    });
  });

  it("404 以后分辨展会还是客户被删时回 401：不标“被删除”，登录恢复后传一次", async () => {
    const { sync, fails, stored } = setup();
    const item = await saveText(context(ALICE, LEAD), "补充", T0);
    fails.submit = { status: 404 };
    fails.notes = { status: 401 };
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({
      state: "saved",
      rejectReason: null,
      maybeSent: false,
      attempts: 0,
    });
    delete fails.submit;
    delete fails.notes;
    await sync.run();
    expect([...stored.values()]).toEqual(["补充"]);
    expect(await listItems(ALICE)).toEqual([]);
  });
});

describe("到期补传：不算试过，同一次打开里恢复后再传", () => {
  it.each<[Step, boolean]>([
    ["notes", false],
    ["transcribe", true],
    ["submit", false],
  ])("停在 %s", async (where, voice) => {
    const { sync, clock, fails, state, stored } = setup();
    if (voice) await saveRecording(context(), new Blob(["abc"], { type: "audio/webm" }), 3000, T0);
    else await saveText(context(), "Marco", T0);
    clock.now = T0 + 8 * DAY_MS;
    fails[where] = UNREACHABLE;
    state.account = null;
    await sync.run();
    expect(await listItems(ALICE)).toMatchObject([{ expiry: "waiting", maybeSent: false }]);
    expect(await listDeleted(ALICE, clock.now)).toEqual([]);

    delete fails[where];
    state.account = ALICE;
    await sync.run();
    expect(stored.size).toBe(1);
    expect(await listDeleted(ALICE, clock.now)).toEqual([]);
  });

  it("查回执时遇到、其实没入库：保留“可能已发出”；恢复后查到没入库，同一次打开里重传", async () => {
    const { sync, clock, fails, stored } = setup();
    await saveText(context(), "Marco", T0);
    clock.now = T0 + 8 * DAY_MS;
    fails.submit = { status: 0, code: "NETWORK" };
    fails.receipts = UNREACHABLE;
    await sync.run();
    expect(await listItems(ALICE)).toMatchObject([{ maybeSent: true, expiry: "waiting" }]);
    delete fails.submit;
    delete fails.receipts;
    await sync.run();
    expect([...stored.values()]).toEqual(["Marco"]);
  });

  it("404 以后分辨展会还是客户被删时回 401：不删，不记进已删除清单", async () => {
    const { sync, clock, fails } = setup();
    await saveText(context(ALICE, LEAD), "补充", T0);
    clock.now = T0 + 8 * DAY_MS;
    fails.submit = { status: 404 };
    fails.notes = { status: 401 };
    await sync.run();
    expect(await listItems(ALICE)).toHaveLength(1);
    expect(await listDeleted(ALICE, clock.now)).toEqual([]);
  });
});

describe("登录还没恢复时的到期检查", () => {
  it("别的账号的内容：满 7 天不删；登录恢复后才删，记进它的清单", async () => {
    const { sync, clock, state } = setup({ unconfirmed: true });
    await saveText(context(BOB), "B 的客户", T0);
    clock.now = T0 + 8 * DAY_MS;
    await sync.runExpiry();
    expect(await listItems(BOB)).toHaveLength(1);
    state.unconfirmed = false;
    await sync.runExpiry();
    expect(await listItems(BOB)).toEqual([]);
    expect(await listDeleted(BOB, clock.now)).toHaveLength(1);
  });

  it("自己的和别的账号的：满 30 天照删", async () => {
    const { sync, clock } = setup({ unconfirmed: true });
    await saveText(context(ALICE), "A 的客户", T0);
    await saveText(context(BOB), "B 的客户", T0);
    clock.now = T0 + 8 * DAY_MS;
    await sync.runExpiry();
    expect(await listItems(ALICE)).toHaveLength(1);
    clock.now = T0 + 30 * DAY_MS;
    await sync.runExpiry();
    expect(await listItems(ALICE)).toEqual([]);
    expect(await listItems(BOB)).toEqual([]);
  });
});

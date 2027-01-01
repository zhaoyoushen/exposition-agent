/**
 * 本机队列的规则测试（技术提案第 3–8 节；ea08c 验收 1–6、ea08d 7–15、16、30 天）。
 * IndexedDB 用 fake-indexeddb，时钟、网络、当前账号全部注入，不依赖真实浏览器和服务器。
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDatabaseForTests } from "./db";
import { syncRow } from "./labels";
import {
  appendChunk,
  countsOf,
  deleteItems,
  finishRecording,
  getItem,
  listDeleted,
  listItems,
  readAudio,
  replaceCard,
  replaceWithText,
  saveCard,
  saveRecording,
  retryTranscription,
  saveText,
  startRecording,
} from "./store";
import { classify, SyncEngine, type MeInfo, type SyncApi, type SyncError } from "./sync";
import { DAY_MS, deleteTimeLabel, stageOf } from "./time";
import type { CaptureContext } from "./types";

const T0 = Date.parse("2026-03-05T15:20:00Z");
const ALICE = "alice";
const BOB = "bob";

function context(owner = ALICE, epoch = "e1"): CaptureContext {
  return {
    ownerUserId: owner,
    teamId: "team-a",
    teamName: "Nordwind 外贸",
    membershipEpoch: epoch,
    exhibitionId: "fair-1",
    exhibitionTimeZone: "Europe/Berlin",
    target: { kind: "inbox" },
  };
}

class FakeApi implements SyncApi {
  meInfo: MeInfo | SyncError = { userId: ALICE, epoch: "e1", teamId: "team-a" };
  stored = new Map<string, string>();
  submits: { id: string; epoch: string; captured: string; kind: string }[] = [];
  submitError: SyncError | null = null;
  /** 提交真的到了服务器，但回应没传回来。 */
  dropResponse = false;
  receiptsError: SyncError | null = null;
  transcript: string | SyncError = "转写文字";
  transcribeCalls = 0;
  async me() {
    if ("status" in this.meInfo) throw this.meInfo;
    return this.meInfo;
  }
  async notesConversation() {
    return "notes-1";
  }
  async transcribe() {
    this.transcribeCalls += 1;
    if (typeof this.transcript !== "string") throw this.transcript;
    return this.transcript;
  }
  cardText: string | SyncError = "Lena Vogt";
  /** 识别请求在路上时做的事（例如用户点了“重拍”）。 */
  duringCard: (() => Promise<unknown>) | null = null;
  cardCalls = 0;
  async recognizeCard(_conversation: string, photo: Blob) {
    this.cardCalls += 1;
    expect(photo.type).toBe("image/jpeg");
    await this.duringCard?.();
    if (typeof this.cardText !== "string") throw this.cardText;
    return this.cardText;
  }
  async submit(
    _conversation: string,
    body: Parameters<SyncApi["submit"]>[1],
    epoch: string,
  ): Promise<unknown> {
    this.submits.push({
      id: body.client_message_id,
      epoch,
      captured: body.client_captured_at,
      kind: body.capture_kind,
    });
    if (this.submitError) throw this.submitError;
    this.stored.set(body.client_message_id, body.content);
    if (this.dropResponse) throw { status: 0, code: "NETWORK" } satisfies SyncError;
    return {};
  }
  async receipts(ids: string[]) {
    if (this.receiptsError) throw this.receiptsError;
    return ids.filter((id) => this.stored.has(id));
  }
}

function engine(api: FakeApi, clock: { now: number }, user: () => string | null = () => ALICE) {
  return new SyncEngine({ api, sessionUser: user, now: () => clock.now });
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  await resetDatabaseForTests();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await resetDatabaseForTests();
});

/** 浏览器明说这台手机没网（`navigator.onLine` 为 false）。 */
const goOffline = () => vi.stubGlobal("navigator", { onLine: false });

describe("存下和上传", () => {
  it("打字记录上传后从手机删除；编号、存下时的 epoch 和首次保存时间原样上传", async () => {
    const clock = { now: T0 };
    const item = await saveText(context(), "  John 要 500 个\n", T0);
    const api = new FakeApi();
    await engine(api, { now: T0 + 1000 }).run();
    expect(api.submits).toEqual([
      { id: item.id, epoch: "e1", captured: item.firstSavedAt, kind: "text" },
    ]);
    expect(api.stored.get(item.id)).toBe("  John 要 500 个\n");
    expect(await listItems(ALICE)).toEqual([]);
    void clock;
  });

  it("录音转写成功后同一事务删除录音；提交失败用存下的文字重试，不再转写", async () => {
    const item = await saveRecording(
      context(),
      new Blob(["abc"], { type: "audio/webm" }),
      3000,
      T0,
    );
    const api = new FakeApi();
    api.submitError = { status: 503 };
    const sync = engine(api, { now: T0 });
    await sync.run();
    const after = await getItem(item.id);
    expect(after?.text).toBe("转写文字");
    expect(after?.chunkCount).toBe(0);
    expect(await readAudio(after!)).toBeNull();
    expect(after?.attempts).toBe(1);
    api.submitError = null;
    await sync.run({ manual: true });
    expect(api.transcribeCalls).toBe(1);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("没认出文字（空文字）不算转写成功：录音保留，不提交", async () => {
    const item = await saveRecording(
      context(),
      new Blob(["abc"], { type: "audio/webm" }),
      3000,
      T0,
    );
    const api = new FakeApi();
    api.transcript = "   \n";
    await engine(api, { now: T0 }).run();
    const after = await getItem(item.id);
    expect(after?.state).toBe("transcribe_failed");
    expect(after?.transcribeFailure).toBe("no_speech");
    expect(after?.text).toBeNull();
    expect(await readAudio(after!)).not.toBeNull();
    expect(api.submits).toEqual([]);
  });

  it("边录边写：每块一条记录，读回时按顺序拼起来；没转正的草稿可以转正", async () => {
    const item = await startRecording(context(), new Blob(["a"]), "audio/webm", T0);
    await appendChunk(item.id, 1, new Blob(["b"]), 2000);
    await appendChunk(item.id, 2, new Blob(["c"]), 3000);
    const draft = await getItem(item.id);
    expect(draft?.state).toBe("recording");
    expect(await (await readAudio(draft!))!.text()).toBe("abc");
    const saved = await finishRecording(item.id);
    expect(saved?.state).toBe("saved");
    expect(saved?.firstSavedAt).toBe(new Date(T0).toISOString());
  });

  it("没有回应时按编号查回执：查到算成功；查询也失败时下一轮先查", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.dropResponse = true;
    await engine(api, { now: T0 }).run();
    expect(await listItems(ALICE)).toEqual([]);
    expect(api.submits).toHaveLength(1);

    const second = await saveText(context(), "y", T0);
    api.receiptsError = { status: 0 };
    const sync = engine(api, { now: T0 });
    await sync.run();
    expect((await getItem(second.id))?.maybeSent).toBe(true);
    api.receiptsError = null;
    api.dropResponse = false;
    await sync.run({ manual: true });
    expect(api.submits.filter((s) => s.id === second.id)).toHaveLength(1); // 没有重发
    expect(await listItems(ALICE)).toEqual([]);
    void item;
  });
});

describe("同步读到的 /me 交给页面（EA-17 验收 8）", () => {
  const flow = (name: string) => ({
    transcription: { recipient: "own_server", name: "", outside_mainland_china: false } as const,
    extraction: { recipient: "third_party", name, outside_mainland_china: true } as const,
  });
  function watched(api: FakeApi, user: () => string | null = () => ALICE) {
    const seen: MeInfo[] = [];
    const sync = new SyncEngine({
      api,
      sessionUser: user,
      now: () => T0,
      onAccount: (me) => seen.push(me),
    });
    return { sync, seen };
  }

  it("有内容要传的一轮：上传之前先把读到的数据去向交出去；每一轮都交，由页面比较", async () => {
    await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.meInfo = { userId: ALICE, epoch: "e1", teamId: "team-a", dataFlow: flow("Acme") };
    const submitsWhenTold: number[] = [];
    const sync = new SyncEngine({
      api,
      sessionUser: () => ALICE,
      now: () => T0,
      onAccount: (me) => {
        expect(me.dataFlow).toEqual(flow("Acme"));
        submitsWhenTold.push(api.submits.length);
      },
    });
    await sync.run();
    expect(submitsWhenTold).toEqual([0]);
    expect(api.submits).toHaveLength(1);
    await saveText(context(), "y", T0);
    await sync.run();
    expect(submitsWhenTold).toEqual([0, 1]);
  });

  it("手机上没有内容：不读 /me，也就不交", async () => {
    const api = new FakeApi();
    const { sync, seen } = watched(api);
    await sync.run();
    expect(seen).toEqual([]);
  });

  it("/me 读不到（离线）：不交", async () => {
    await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.meInfo = { status: 0 };
    const { sync, seen } = watched(api);
    await sync.run();
    expect(seen).toEqual([]);
  });

  it("读到的是别的账号（账号刚换过）：不交，这一轮作废", async () => {
    await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.meInfo = { userId: BOB, epoch: "e9", teamId: "team-b", dataFlow: flow("Acme") };
    const { sync, seen } = watched(api);
    await sync.run();
    expect(seen).toEqual([]);
    expect(api.submits).toEqual([]);
  });
});

describe("名片（EA-09）", () => {
  const photo = (text = "photo") => new Blob([text], { type: "image/jpeg" });

  it("识别成功：同一事务写回文字、删照片，再带组编号提交", async () => {
    const card = await saveCard(context(), photo(), T0);
    expect(card.captureGroupId).toMatch(/^[0-9a-f-]{36}$/);
    const spoken = await saveText(
      { ...context(), captureGroupId: card.captureGroupId },
      "要 500 个",
      T0 + 1,
    );
    expect(spoken.captureGroupId).toBe(card.captureGroupId);
    const api = new FakeApi();
    api.submitError = { status: 503 };
    const sync = engine(api, { now: T0 + 2 });
    await sync.run();
    const after = await getItem(card.id);
    expect(after).toMatchObject({ text: "Lena Vogt", chunkCount: 0 });
    expect(await readAudio(after!)).toBeNull();
    api.submitError = null;
    await sync.run({ manual: true });
    expect(api.cardCalls).toBe(1);
    expect(api.transcribeCalls).toBe(0);
    expect(api.stored.get(card.id)).toBe("Lena Vogt");
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("补充给已有客户的名片不带组编号", async () => {
    const target = { kind: "lead", leadId: "l", conversationId: "c", leadName: null } as const;
    expect((await saveCard({ ...context(), target }, photo(), T0)).captureGroupId).toBeNull();
  });

  it.each([
    [{ status: 422, code: "CARD_NO_TEXT" }, "no_speech"],
    [{ status: 422, code: "CARD_RECOGNITION_NOT_CONFIGURED" }, "not_configured"],
    [{ status: 413, code: "HTTP_413" }, "failed"],
    ["  ", "no_speech"],
  ] as const)("再试也没用的失败 %j：照片保留，等用户处理", async (result, reason) => {
    const card = await saveCard(context(), photo(), T0);
    const api = new FakeApi();
    api.cardText = result;
    await engine(api, { now: T0 }).run();
    const after = await getItem(card.id);
    expect(after).toMatchObject({ state: "transcribe_failed", transcribeFailure: reason });
    expect(await readAudio(after!)).not.toBeNull();
    expect(api.submits).toEqual([]);
  });

  it("暂时失败（超时、服务不可用）：照片保留，下一轮自动再试", async () => {
    const card = await saveCard(context(), photo(), T0);
    const api = new FakeApi();
    api.cardText = { status: 503, code: "CARD_RECOGNITION_TIMEOUT" };
    const sync = engine(api, { now: T0 });
    await sync.run();
    expect(await getItem(card.id)).toMatchObject({ state: "saved", attempts: 1, text: null });
    api.cardText = "Lena Vogt";
    await sync.run({ manual: true });
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("重拍：换新编号，旧照片同时删掉；组、目标、首次保存时间不变", async () => {
    const old = await saveCard(context(), photo("old"), T0);
    const next = await replaceCard(old, photo("new"));
    expect(next.id).not.toBe(old.id);
    expect(next).toMatchObject({
      captureGroupId: old.captureGroupId,
      firstSavedAt: old.firstSavedAt,
      target: old.target,
    });
    expect((await listItems(ALICE)).map((item) => item.id)).toEqual([next.id]);
    expect(await (await readAudio(next))!.text()).toBe("new");
    expect(await readAudio(old)).toBeNull();
  });

  it("识别途中重拍：旧照片的结果不提交，新照片照常识别", async () => {
    const old = await saveCard(context(), photo("old"), T0);
    const api = new FakeApi();
    api.duringCard = () => replaceCard(old, photo("new"));
    const sync = engine(api, { now: T0 });
    await sync.run();
    expect(api.submits).toEqual([]);
    api.duringCard = null;
    const [next] = await listItems(ALICE);
    await sync.run();
    expect(api.submits.map((item) => item.id)).toEqual([next.id]);
  });

  it("重拍时旧的已经识别出文字：旧的留着，新照片也存下，不丢内容", async () => {
    const old = await saveCard(context(), photo(), T0);
    const api = new FakeApi();
    api.submitError = { status: 503 };
    await engine(api, { now: T0 }).run();
    const next = await replaceCard(old, photo("new"));
    expect((await listItems(ALICE)).map((item) => item.id).sort()).toEqual(
      [old.id, next.id].sort(),
    );
  });

  it("手动填写：文字代替照片，仍在同一组", async () => {
    const card = await saveCard(context(), photo(), T0);
    expect(
      await replaceWithText(card.id, { ...context(), captureGroupId: card.captureGroupId }, "Lena"),
    ).toMatchObject({
      captureKind: "text",
      captureGroupId: card.captureGroupId,
      chunkCount: 0,
    });
    expect(await readAudio(card)).toBeNull();
  });
});

describe("无法上传（ea08c 验收 1–5）", () => {
  it("读到 /me 的 epoch 不同：立即标无法上传，不发上传请求", async () => {
    const item = await saveText(context(ALICE, "old"), "x", T0);
    const api = new FakeApi();
    api.meInfo = { userId: ALICE, epoch: "new", teamId: "personal" };
    await engine(api, { now: T0 }).run();
    expect(api.submits).toEqual([]);
    expect((await getItem(item.id))?.blocked).toEqual({
      reason: "epoch_mismatch",
      rejoined: false,
    });
  });

  it("一直离线（/me 读不到）时保持待上传", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.meInfo = { status: 0 };
    await engine(api, { now: T0 }).run();
    expect((await getItem(item.id))?.blocked).toBeNull();
  });

  it("上传 409/403 标无法上传；5xx 或没有回应仍待上传", async () => {
    const a = await saveText(context(), "a", T0);
    const api = new FakeApi();
    api.submitError = { status: 409, code: "MEMBERSHIP_EPOCH_MISMATCH" };
    await engine(api, { now: T0 }).run();
    expect((await getItem(a.id))?.blocked?.reason).toBe("epoch_mismatch");
    const b = await saveText(context(), "b", T0);
    api.submitError = { status: 503 };
    await engine(api, { now: T0 }).run();
    expect((await getItem(b.id))?.blocked).toBeNull();
    expect((await getItem(b.id))?.state).toBe("saved");
  });

  it("重新加入同一团队后旧内容仍无法上传，新内容可以上传", async () => {
    const old = await saveText(context(ALICE, "e1"), "old", T0);
    const api = new FakeApi();
    api.meInfo = { userId: ALICE, epoch: "e2", teamId: "team-a" };
    const sync = engine(api, { now: T0 });
    await sync.run();
    expect((await getItem(old.id))?.blocked).toEqual({ reason: "epoch_mismatch", rejoined: true });
    const fresh = await saveText(context(ALICE, "e2"), "new", T0);
    await sync.run();
    expect(await getItem(fresh.id)).toBeNull();
    expect(await getItem(old.id)).not.toBeNull();
  });

  it("被拒绝前其实已经入库（回执查得到）：按成功删除，不算无法上传", async () => {
    const item = await saveText(context(ALICE, "e1"), "x", T0);
    const api = new FakeApi();
    api.dropResponse = true;
    api.receiptsError = { status: 0 };
    await engine(api, { now: T0 }).run();
    expect((await getItem(item.id))?.maybeSent).toBe(true);
    api.receiptsError = null;
    api.meInfo = { userId: ALICE, epoch: "new", teamId: "personal" };
    await engine(api, { now: T0 }).run();
    expect(await getItem(item.id)).toBeNull();
  });

  it("别的 4xx：被明确拒绝，不自动重试", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.submitError = { status: 422, code: "VALIDATION_ERROR", message: "不合规" };
    const sync = engine(api, { now: T0 });
    await sync.run();
    expect((await getItem(item.id))?.state).toBe("rejected");
    await sync.run({ manual: true });
    expect(api.submits).toHaveLength(1);
  });
});

describe("到期（ea08d 验收 7–15，ea08e，30 天）", () => {
  it("到期有网且标识相同：先补传，成功后不进清单，服务器拿到原来的首次保存时间", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    await engine(api, { now: T0 + 7 * DAY_MS + 1 }).run();
    expect(api.submits[0].captured).toBe(item.firstSavedAt);
    expect(await listDeleted(ALICE, T0 + 8 * DAY_MS)).toEqual([]);
  });

  it("到期没网：不删，不进清单；连上以后补传", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    const ok = api.meInfo;
    goOffline();
    api.meInfo = { status: 0 };
    const sync = engine(api, { now: T0 + 7 * DAY_MS });
    await sync.run();
    expect(await getItem(item.id)).toEqual(item);
    expect(await listDeleted(ALICE, T0 + 7 * DAY_MS)).toEqual([]);
    vi.unstubAllGlobals();
    api.meInfo = ok;
    await sync.run();
    expect([...api.stored.keys()]).toEqual([item.id]);
    expect(await listItems(ALICE)).toEqual([]);
    expect(await listDeleted(ALICE, T0 + 7 * DAY_MS)).toEqual([]);
  });

  it("到期补传没有明确结果、回执查到：按成功，不进清单", async () => {
    await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.dropResponse = true;
    await engine(api, { now: T0 + 7 * DAY_MS }).run();
    expect(await listItems(ALICE)).toEqual([]);
    expect(await listDeleted(ALICE, T0 + 7 * DAY_MS)).toEqual([]);
  });

  it("到期补传没有明确结果、查回执也没有结果：保留，“已到期，等待上传”，还没到再试的时间不再试", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.submitError = { status: 0 };
    api.receiptsError = { status: 0 };
    const sync = engine(api, { now: T0 + 7 * DAY_MS });
    await sync.run();
    const after = await getItem(item.id);
    expect(after?.expiry).toBe("waiting");
    await sync.run();
    expect(api.submits).toHaveLength(1); // 还在等 5 秒的退避
    // “立即同步”对等待上传的内容再试一次，用原编号（PR #27）。
    api.submitError = null;
    api.receiptsError = null;
    await sync.run({ manual: true });
    expect(api.submits.map((s) => s.id)).toEqual([item.id, item.id]);
    expect(await getItem(item.id)).toBeNull();
  });

  it("后台不到 10 分钟回来：接着原来的退避；满 10 分钟算新的打开，从头算起（架构师 Q12）", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.submitError = { status: 0 };
    api.receiptsError = { status: 0 };
    const clock = { now: T0 + 7 * DAY_MS };
    const sync = engine(api, clock);
    await sync.run();
    api.receiptsError = null; // 之后查得到“没入库”，补传才有机会再试
    sync.onHidden();
    clock.now += 9 * 60 * 1000;
    sync.onVisible();
    await sync.run();
    expect(api.submits).toHaveLength(2); // 5 秒早就满了
    expect(sync.nextRetryAt()).toBe(clock.now + 30_000);
    sync.onHidden();
    clock.now += 10 * 60 * 1000;
    sync.onVisible();
    await sync.run();
    expect(api.submits.map((s) => s.id)).toEqual([item.id, item.id, item.id]);
    expect(sync.nextRetryAt()).toBe(clock.now + 5_000);
  });

  it("标识不同的到期内容：不发上传请求，直接删并记清单", async () => {
    await saveText(context(ALICE, "old"), "x", T0);
    const api = new FakeApi();
    api.meInfo = { userId: ALICE, epoch: "new", teamId: "personal" };
    await engine(api, { now: T0 + 7 * DAY_MS }).run();
    expect(api.submits).toEqual([]);
    expect((await listDeleted(ALICE, T0 + 7 * DAY_MS)).map((e) => e.reason)).toEqual([
      "unuploadable_expired",
    ]);
  });

  it("别的账号登录时 A 的内容到期：删除，记进 A 的清单，B 看不到", async () => {
    await saveText(context(ALICE), "x", T0);
    const api = new FakeApi();
    await engine(api, { now: T0 + 7 * DAY_MS }, () => BOB).runExpiry();
    expect(await listItems(ALICE)).toEqual([]);
    expect(await listDeleted(BOB, T0 + 7 * DAY_MS)).toEqual([]);
    const entries = await listDeleted(ALICE, T0 + 7 * DAY_MS);
    expect(entries.map((e) => [e.reason, e.notified])).toEqual([["expired", false]]);
  });

  it("没有人登录时到期不删（登录页），只执行 30 天硬上限", async () => {
    const item = await saveText(context(ALICE), "x", T0);
    const api = new FakeApi();
    await engine(api, { now: T0 + 8 * DAY_MS }, () => null).runExpiry();
    expect(await getItem(item.id)).not.toBeNull();
    await engine(api, { now: T0 + 30 * DAY_MS }, () => null).runExpiry();
    expect(await getItem(item.id)).toBeNull();
    expect((await listDeleted(ALICE, T0 + 30 * DAY_MS)).map((e) => e.reason)).toEqual([
      "hard_limit",
    ]);
  });

  it("30 天硬上限：一直“已到期，等待上传”的、没网时的，都删除并记清单", async () => {
    const waiting = await saveText(context(), "waiting", T0);
    const api = new FakeApi();
    api.submitError = { status: 0 };
    api.receiptsError = { status: 0 };
    await engine(api, { now: T0 + 7 * DAY_MS }).run();
    expect((await getItem(waiting.id))?.expiry).toBe("waiting");
    const offline = await saveText(context(), "offline", T0);
    api.meInfo = { status: 0 };
    void offline;
    await engine(api, { now: T0 + 30 * DAY_MS }).runExpiry();
    expect(await listItems(ALICE)).toEqual([]);
    const reasons = (await listDeleted(ALICE, T0 + 30 * DAY_MS)).map((e) => e.reason);
    expect(reasons.sort()).toEqual(["hard_limit", "hard_limit"]);
  });

  it("清单最多 200 条或 90 天，旧的被清掉、新的保留（验收 16）", async () => {
    const api = new FakeApi();
    const old = await saveText(context(), "old", T0);
    await engine(api, { now: T0 + 30 * DAY_MS }, () => null).runExpiry();
    for (let n = 0; n < 201; n += 1) await saveText(context(), `n${n}`, T0 + DAY_MS);
    await engine(api, { now: T0 + 31 * DAY_MS }, () => null).runExpiry();
    const later = T0 + 31 * DAY_MS;
    expect((await listDeleted(ALICE, later)).length).toBe(200);
    expect((await listDeleted(ALICE, later)).some((e) => e.itemId === old.id)).toBe(false);
    const muchLater = T0 + 125 * DAY_MS;
    expect(await listDeleted(ALICE, muchLater)).toEqual([]);
  });

  it("改手机时区：到期的绝对时刻不变，只改显示的钟点（验收 15）", async () => {
    const item = await saveText(context(), "x", T0);
    const now = T0 + 6.5 * DAY_MS;
    expect(stageOf(item, now)).toBe("warning");
    const berlin = deleteTimeLabel(T0 + 7 * DAY_MS, now, "Europe/Berlin", "Europe/Berlin");
    const shanghai = deleteTimeLabel(T0 + 7 * DAY_MS, now, "Europe/Berlin", "Asia/Shanghai");
    expect(berlin).toBe("今天 16:20 删除");
    expect(shanghai).toBe("今天 23:20 删除（手机时间）");
    // 24 小时以上写日期。
    expect(deleteTimeLabel(T0 + 7 * DAY_MS, T0, "Europe/Berlin", "Europe/Berlin")).toBe(
      "3月12日 16:20 删除",
    );
  });
});

describe("放弃本机内容（ea08b 第 2 点）", () => {
  it("只删这个账号的待上传内容，不碰别的账号，返回删除条数", async () => {
    await saveText(context(ALICE), "a1", T0);
    await saveText(context(ALICE), "a2", T0);
    await saveText(context(BOB), "b1", T0);
    expect(await deleteItems(ALICE, () => true)).toEqual({ deleted: 2, remaining: 0 });
    expect(await listItems(BOB)).toHaveLength(1);
  });

  it("停止同步时等正在上传的那一条结束，返回时没有请求在路上", async () => {
    await saveText(context(), "x", T0);
    const api = new FakeApi();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = api.submit.bind(api);
    api.submit = async (...args) => {
      await gate;
      return original(...args);
    };
    const sync = engine(api, { now: T0 });
    const running = sync.run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    let stopped = false;
    const stopping = sync.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stopped).toBe(false);
    release();
    await stopping;
    await running;
    expect(stopped).toBe(true);
    expect(sync.inFlight).toBeNull();
  });

  it("令牌能刷新（默认）：stop() 仍然等进行中的一轮——卡在 /me 时也等", async () => {
    await saveText(context(), "x", T0);
    const api = new FakeApi();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = api.me.bind(api);
    api.me = async () => {
      await gate;
      return original();
    };
    const sync = engine(api, { now: T0 });
    const running = sync.run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    let stopped = false;
    const stopping = sync.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stopped).toBe(false);
    release();
    await stopping;
    await running;
  });

  it("令牌不可能刷新：stop({ wait: false }) 立刻返回；进行中的一轮之后不会把已放弃的内容传上去", async () => {
    const kept = await saveText(context(), "放弃前就有的另一条", T0);
    const discarded = await saveText(context(), "要放弃的这一条", T0 - 1000);
    const api = new FakeApi();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const original = api.me.bind(api);
    api.me = async () => {
      await gate; // 卡在刷新令牌（拿到令牌之前发不出请求）
      return original();
    };
    const sync = engine(api, { now: T0 });
    const running = sync.run();
    await new Promise((resolve) => setTimeout(resolve, 10));
    let stopped = false;
    await sync.stop({ wait: false }).then(() => (stopped = true));
    expect(stopped).toBe(true); // 没等那一轮
    await deleteItems(ALICE, (item) => item.id === discarded.id);
    sync.resume();
    release(); // 这时令牌又能用了：那一轮接着跑
    await running;
    expect(api.submits.map((sent) => sent.id)).not.toContain(discarded.id);
    // 被叫停的那一轮什么都不传；下一轮照常传还在的内容。
    expect(api.submits).toEqual([]);
    await sync.run();
    expect(api.submits.map((sent) => sent.id)).toEqual([kept.id]);
  });
});

/**
 * 同一个浏览器两个标签页（QA EA-QA-21 D1）：标签页 2 换成 B 登录，共用的会话变成 B 的，
 * 标签页 1 还在为 A 同步。替身按 `apiRequest` 的规则核对 `owner`：会话不是 owner 就什么都不发。
 */
class TwoTabApi extends FakeApi {
  /** 共用的登录会话此刻属于谁。 */
  account: string = ALICE;
  conversations: string[] = [];
  /** 在某个请求“发出之后、回答到达之前”执行（模拟这时另一个标签页换了账号）。 */
  during: Partial<Record<"me" | "transcribe" | "submit" | "notes", () => void>> = {};
  private guard(owner: string) {
    if (this.account !== owner) throw { status: 401, code: "ACCOUNT_CHANGED" } satisfies SyncError;
  }
  async me(owner?: string) {
    this.guard(owner ?? ALICE);
    const info = await super.me();
    this.during.me?.();
    return { ...info, userId: owner ?? ALICE };
  }
  async notesConversation(_exhibition?: string, owner?: string) {
    this.guard(owner ?? ALICE);
    this.during.notes?.();
    return `notes-${owner}`;
  }
  async transcribe(_c?: string, _a?: Blob, owner?: string) {
    this.guard(owner ?? ALICE);
    this.during.transcribe?.();
    return super.transcribe();
  }
  async submit(
    conversation: string,
    body: Parameters<SyncApi["submit"]>[1],
    epoch: string,
    owner?: string,
  ): Promise<unknown> {
    this.guard(owner ?? ALICE);
    this.conversations.push(conversation);
    const during = this.during.submit;
    if (!during) return super.submit(conversation, body, epoch);
    try {
      return await super.submit(conversation, body, epoch);
    } finally {
      during();
    }
  }
  async receipts(ids: string[], owner?: string) {
    this.guard(owner ?? ALICE);
    return super.receipts(ids);
  }
}

function twoTabEngine(api: TwoTabApi, user: () => string | null = () => ALICE) {
  return new SyncEngine({
    api,
    sessionUser: user,
    currentAccount: async () => api.account,
    now: () => T0,
  });
}

describe("两个标签页换账号（D1）", () => {
  it("读令牌时会话已是 B：A 的内容不发出去，原样留着（不标无法上传、不记失败）", async () => {
    const item = await saveText(context(), "A 的客户", T0);
    const api = new TwoTabApi();
    api.during.me = () => (api.account = BOB);
    await twoTabEngine(api).run();
    expect(api.submits).toEqual([]);
    const after = await getItem(item.id);
    expect(after).toMatchObject({ state: "saved", blocked: null, maybeSent: false, attempts: 0 });
  });

  it("提交的回答 409 到达时账号已经换了：不标无法上传，保留“可能已发出”；A 回来后按编号定结果", async () => {
    const item = await saveText(context(), "A 的客户", T0);
    const api = new TwoTabApi();
    api.submitError = { status: 409, code: "MEMBERSHIP_EPOCH_MISMATCH" };
    api.during.submit = () => (api.account = BOB);
    await twoTabEngine(api).run();
    expect(await getItem(item.id)).toMatchObject({
      blocked: null,
      maybeSent: true,
      state: "saved",
    });

    // A 在这个浏览器里又登录：先查回执（没入库）、再正常上传。
    api.account = ALICE;
    api.submitError = null;
    api.during = {};
    await twoTabEngine(api).run();
    expect(await getItem(item.id)).toBeNull();
    expect(api.stored.get(item.id)).toBe("A 的客户");
  });

  it("转写的回答到达时账号已经换了：录音原样保留，不标“没认出文字”或“转写失败”", async () => {
    const item = await saveRecording(
      context(),
      new Blob(["abc"], { type: "audio/webm" }),
      3000,
      T0,
    );
    const api = new TwoTabApi();
    api.transcript = { status: 422, code: "TRANSCRIPTION_INVALID_TEXT" };
    api.during.transcribe = () => (api.account = BOB);
    await twoTabEngine(api).run();
    const after = await getItem(item.id);
    expect(after).toMatchObject({ state: "saved", blocked: null, text: null });
    expect(after?.transcribeFailure ?? null).toBeNull();
    expect(await readAudio(after!)).not.toBeNull();
    expect(api.submits).toEqual([]);
  });

  it("随手记会话 id 按账号缓存：B 登录期间读到的 id 不会拿来传 A 的内容（进待处理和进客户都对）", async () => {
    const api = new TwoTabApi();
    // 同一个页面、同一个引擎：B 先在这个浏览器里同步了一条（同一个展会），缓存里有 B 的会话 id。
    let user = BOB;
    const sync = twoTabEngine(api, () => user);
    api.account = BOB;
    await saveText(context(BOB), "B 的笔记", T0);
    api.meInfo = { userId: BOB, epoch: "e1", teamId: "team-a" };
    await sync.run();
    expect(api.conversations).toEqual([`notes-${BOB}`]);

    // 换回 A：进待处理的一条用 A 自己的会话；补充给客户的一条用客户的会话。
    api.account = ALICE;
    user = ALICE;
    api.meInfo = { userId: ALICE, epoch: "e1", teamId: "team-a" };
    const inbox = await saveText(context(), "A 的待处理", T0);
    const toLead = await saveText(
      {
        ...context(),
        target: { kind: "lead", leadId: "lead-1", leadName: "Lena", conversationId: "lead-conv-1" },
      },
      "A 补充给 Lena",
      T0 + 1,
    );
    await sync.run();
    expect(api.conversations.slice(1)).toEqual([`notes-${ALICE}`, "lead-conv-1"]);
    expect(await getItem(inbox.id)).toBeNull();
    expect(await getItem(toLead.id)).toBeNull();
  });

  it("一轮开始时会话已是 B：A 的到期内容不删除、不进清单（不当成没网），A 回来后补传", async () => {
    const item = await saveText(context(), "A 的到期内容", T0);
    const api = new TwoTabApi();
    api.account = BOB;
    const later = T0 + 7 * DAY_MS + 3600_000; // 满 7 天、未满 30 天
    const sync = new SyncEngine({
      api,
      sessionUser: () => ALICE,
      currentAccount: async () => api.account,
      now: () => later,
    });
    await sync.run();
    expect(await getItem(item.id)).not.toBeNull();
    expect(await listDeleted(ALICE, later)).toEqual([]);
    expect(api.submits).toEqual([]);

    // 这一半只说明“这一轮”本身什么都没动；真实页面上 B 登录期间，A 的到期内容会被 B 页面的
    // `runExpiry` 删除并记进 A 的清单（提案 5.1 第 2 行），不会等到 A 回来补传。
    api.account = ALICE;
    await sync.run();
    expect(await getItem(item.id)).toBeNull();
    expect(api.stored.get(item.id)).toBe("A 的到期内容");
    expect(await listDeleted(ALICE, later)).toEqual([]);
  });

  it("真的没网（/me 读不到、会话还是 A）：到期内容不删，满 30 天才删除并记清单", async () => {
    const item = await saveText(context(), "A 的到期内容", T0);
    const api = new TwoTabApi();
    goOffline();
    api.meInfo = { status: 0, code: "NETWORK" };
    const clock = { now: T0 + 7 * DAY_MS + 3600_000 };
    const sync = new SyncEngine({
      api,
      sessionUser: () => ALICE,
      currentAccount: async () => api.account,
      now: () => clock.now,
    });
    await sync.run();
    clock.now = T0 + 30 * DAY_MS - 1;
    await sync.runExpiry();
    await sync.run();
    expect(await getItem(item.id)).toEqual(item);
    expect(await listDeleted(ALICE, clock.now)).toEqual([]);
    clock.now = T0 + 30 * DAY_MS;
    await sync.runExpiry();
    expect(await getItem(item.id)).toBeNull();
    expect((await listDeleted(ALICE, clock.now)).map((entry) => entry.reason)).toEqual([
      "hard_limit",
    ]);
  });

  it("离线满 7 天、令牌也过期（读不到会话，/me 401）：到期内容不删，重新登录后补传（取代 R1）", async () => {
    const item = await saveText(context(), "A 的到期内容", T0);
    const api = new FakeApi();
    const ok = api.meInfo;
    api.meInfo = { status: 401 };
    const later = T0 + 7 * DAY_MS + 3600_000;
    let account: string | null = null;
    const sync = new SyncEngine({
      api,
      sessionUser: () => ALICE,
      currentAccount: async () => account,
      now: () => later,
    });
    await sync.run();
    expect(await getItem(item.id)).toEqual(item);
    expect(await listDeleted(ALICE, later)).toEqual([]);
    account = ALICE;
    api.meInfo = ok;
    await sync.run();
    expect([...api.stored.keys()]).toEqual([item.id]);
    expect(await listItems(ALICE)).toEqual([]);
    expect(await listDeleted(ALICE, later)).toEqual([]);
  });

  it("随手记会话 id 的回答到达时账号已经换了：不缓存、不上传，内容原样", async () => {
    const item = await saveText(context(), "A 的客户", T0);
    const api = new TwoTabApi();
    api.during.notes = () => (api.account = BOB);
    await twoTabEngine(api).run();
    expect(api.submits).toEqual([]);
    expect(await getItem(item.id)).toMatchObject({ state: "saved", blocked: null, attempts: 0 });
  });
});

/**
 * 架构师审阅 568232d：被叫停时这一轮可能正在等令牌（读令牌在请求函数里面）。替身按 `apiRequest` 的顺序：
 * 先等“读令牌”（gate），再调发出前核对（guard），通过了才算发出。
 */
class GatedApi extends FakeApi {
  gate: Promise<void> = Promise.resolve();
  /** true：gate 放在核对之后（请求已经在线上，等回答）。 */
  gateAfterGuard = false;
  transcribed = 0;
  private async pass(guard?: () => Promise<boolean>) {
    if (!this.gateAfterGuard) await this.gate;
    if (guard && !(await guard())) throw { status: 0, code: "CANCELLED" } satisfies SyncError;
    if (this.gateAfterGuard) await this.gate;
  }
  async submit(
    conversation: string,
    body: Parameters<SyncApi["submit"]>[1],
    epoch: string,
    _owner?: string,
    guard?: () => Promise<boolean>,
  ): Promise<unknown> {
    await this.pass(guard);
    return super.submit(conversation, body, epoch);
  }
  async transcribe(
    _conversation?: string,
    _audio?: Blob,
    _owner?: string,
    guard?: () => Promise<boolean>,
  ) {
    await this.pass(guard);
    this.transcribed += 1;
    return super.transcribe();
  }
}

function gated(api: GatedApi) {
  let release: () => void = () => {};
  api.gate = new Promise<void>((resolve) => (release = resolve));
  return () => release();
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("放弃时不等同步：等令牌期间被叫停的请求不发（架构师审阅 568232d）", () => {
  it("提交：卡在读令牌时放弃并删掉这一条，令牌回来后不提交", async () => {
    const item = await saveText(context(), "要放弃的这一条", T0);
    const api = new GatedApi();
    const release = gated(api);
    const sync = engine(api, { now: T0 });
    const running = sync.run();
    await tick();
    await sync.stop({ wait: false });
    await deleteItems(ALICE, (row) => row.id === item.id);
    sync.resume();
    release();
    await running;
    expect(api.submits).toEqual([]);
    expect(api.stored.size).toBe(0);
  });

  it("转写：卡在读令牌时放弃并删掉这条录音，令牌回来后不送去转写", async () => {
    const item = await saveRecording(
      context(),
      new Blob(["abc"], { type: "audio/webm" }),
      3000,
      T0,
    );
    const api = new GatedApi();
    const release = gated(api);
    const sync = engine(api, { now: T0 });
    const running = sync.run();
    await tick();
    await sync.stop({ wait: false });
    await deleteItems(ALICE, (row) => row.id === item.id);
    sync.resume();
    release();
    await running;
    expect(api.transcribed).toBe(0);
    expect(api.submits).toEqual([]);
  });

  it("放弃的是另一条、这一条还在：这一轮也不发，这一条不会停在“可能已发出”", async () => {
    const item = await saveText(context(), "还在的这一条", T0);
    const other = await saveText(context(), "放弃的另一条", T0 + 1000);
    const api = new GatedApi();
    const release = gated(api);
    const sync = engine(api, { now: T0 + 2000 });
    const running = sync.run();
    await tick();
    await sync.stop({ wait: false });
    await deleteItems(ALICE, (row) => row.id === other.id);
    sync.resume();
    release();
    await running;
    expect(api.submits).toEqual([]);
    expect(await getItem(item.id)).toMatchObject({ maybeSent: false, attempts: 0 });
  });

  it("请求已经在线上（通过了核对、等回答）：stop({ wait: false }) 仍然等它", async () => {
    await saveText(context(), "x", T0);
    const api = new GatedApi();
    api.gateAfterGuard = true;
    const release = gated(api);
    const sync = engine(api, { now: T0 });
    const running = sync.run();
    await tick();
    let stopped = false;
    const stopping = sync.stop({ wait: false }).then(() => (stopped = true));
    await tick();
    expect(stopped).toBe(false);
    release();
    await stopping;
    await running;
    expect(stopped).toBe(true);
  });
});

/** 服务器限流（429）：等一会儿再传，不算失败（架构师 PR A 规则 1–3，Designer 的 429 条件）。 */
describe("429 只表示等一会儿", () => {
  const LIMITED = { status: 429, code: "RATE_LIMITED" };
  const audio = () => new Blob(["abc"], { type: "audio/webm" });
  const voice = (at = T0) => saveRecording(context(), audio(), 3000, at);

  it("录音收到 429 + Retry-After: 40：内容原样，标签仍是“在手机上”，约 40 秒后再传成功", async () => {
    const item = await voice();
    const api = new FakeApi();
    api.transcript = { ...LIMITED, retryAfter: 40 };
    const clock = { now: T0 };
    const sync = engine(api, clock);
    await sync.run();
    expect(await getItem(item.id)).toEqual(item);
    expect(syncRow(item, { now: T0, online: true, inFlight: null }).chip.text).toBe("在手机上");
    expect(countsOf(await listItems(ALICE), false)).toMatchObject({ pending: 1, rejected: 0 });
    expect(sync.nextRetryAt()).toBe(T0 + 40_000);

    api.transcript = "转写文字";
    clock.now = T0 + 39_000;
    await sync.run();
    expect(api.transcribeCalls).toBe(1);
    clock.now = T0 + 40_000;
    await sync.run();
    expect(api.transcribeCalls).toBe(2);
    expect(await getItem(item.id)).toBeNull();
  });

  it.each([
    [0, 1_000],
    [1, 1_000],
    [3, 3_000],
    [3000, 600_000],
  ])("Retry-After: %i 等 %i 毫秒；连着几次也不加倍", async (retryAfter, wait) => {
    await voice();
    const api = new FakeApi();
    api.transcript = { ...LIMITED, retryAfter };
    const clock = { now: T0 };
    const sync = engine(api, clock);
    for (let n = 0; n < 3; n += 1) {
      await sync.run();
      expect(sync.nextRetryAt()).toBe(clock.now + wait);
      clock.now += wait;
    }
    expect(api.transcribeCalls).toBe(3);
  });

  it("没有 Retry-After：按 5 秒、30 秒、2 分钟、10 分钟等，一直试；传成功后从头数", async () => {
    const item = await voice();
    const api = new FakeApi();
    api.transcript = LIMITED;
    const clock = { now: T0 };
    const sync = engine(api, clock);
    for (const wait of [5_000, 30_000, 120_000, 600_000, 600_000]) {
      await sync.run();
      expect(sync.nextRetryAt()).toBe(clock.now + wait);
      clock.now += wait;
    }
    expect(await getItem(item.id)).toEqual(item);
    api.transcript = "转写文字";
    await sync.run();
    expect(await getItem(item.id)).toBeNull();
    await voice(clock.now);
    api.transcript = LIMITED;
    await sync.run();
    expect(sync.nextRetryAt()).toBe(clock.now + 5_000);
  });

  it("这一轮到此为止：后面的内容不发，等待期间新存的也不发，等满后都传", async () => {
    await saveText(context(), "第一条", T0);
    await saveText(context(), "第二条", T0 + 1);
    const api = new FakeApi();
    api.submitError = { ...LIMITED, retryAfter: 40 };
    const clock = { now: T0 + 10 };
    const sync = engine(api, clock);
    await sync.run();
    expect(api.submits).toHaveLength(1);
    await saveText(context(), "等待期间存的", clock.now);
    await sync.run();
    expect(api.submits).toHaveLength(1);
    for (const item of await listItems(ALICE))
      expect(item).toMatchObject({ state: "saved", attempts: 0, maybeSent: false });
    api.submitError = null;
    clock.now += 40_000;
    await sync.run();
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("等待期间点“立即同步”：马上再试；又是 429 还是原样", async () => {
    const item = await voice();
    const api = new FakeApi();
    api.transcript = { ...LIMITED, retryAfter: 40 };
    const sync = engine(api, { now: T0 });
    await sync.run();
    await sync.run({ manual: true });
    expect(api.transcribeCalls).toBe(2);
    expect(await getItem(item.id)).toEqual(item);
  });

  it("“重新转写”遇到 429：回到原来的失败状态，录音还在；等待期间再点也一样", async () => {
    const item = await voice();
    const api = new FakeApi();
    api.transcript = "";
    const sync = engine(api, { now: T0 });
    await sync.run();
    const failed = await getItem(item.id);
    expect(failed?.state).toBe("transcribe_failed");
    api.transcript = { ...LIMITED, retryAfter: 40 };
    for (let n = 0; n < 2; n += 1) {
      await retryTranscription(item.id);
      await sync.run();
      expect(await getItem(item.id)).toEqual(failed);
    }
    expect(await readAudio(failed!)).not.toBeNull();
  });

  const card = (at = T0) => saveCard(context(), new Blob(["photo"], { type: "image/jpeg" }), at);

  it("名片收到 429：内容原样，标签“在手机上”；等满后再试，成功后不再算等待", async () => {
    const item = await card();
    const api = new FakeApi();
    api.cardText = { ...LIMITED, retryAfter: 40 };
    const clock = { now: T0 };
    const sync = engine(api, clock);
    expect(sync.waitingAfterLimit()).toBe(false);
    await sync.run();
    expect(await getItem(item.id)).toEqual(item);
    expect(syncRow(item, { now: T0, online: true, inFlight: null }).chip.text).toBe("在手机上");
    expect(sync.waitingAfterLimit()).toBe(true);
    await sync.run();
    expect(api.cardCalls).toBe(1);
    api.cardText = "Lena Vogt";
    clock.now += 40_000;
    expect(sync.waitingAfterLimit()).toBe(true);
    await sync.run();
    expect(await getItem(item.id)).toBeNull();
    expect(sync.waitingAfterLimit()).toBe(false);
  });

  it("名片到期补传收到 429：照片不删，等满后再试", async () => {
    const item = await card();
    const api = new FakeApi();
    api.cardText = { ...LIMITED, retryAfter: 40 };
    const clock = { now: T0 + 7 * DAY_MS };
    const sync = engine(api, clock);
    await sync.run();
    const waiting = await getItem(item.id);
    expect(waiting).toMatchObject({ expiry: "waiting", state: "saved", attempts: 0 });
    expect(await readAudio(waiting!)).not.toBeNull();
    api.cardText = "Lena Vogt";
    clock.now += 40_000;
    await sync.run();
    expect(await getItem(item.id)).toBeNull();
    expect(await listDeleted(ALICE, clock.now)).toEqual([]);
  });

  it.each(["CARD_NO_TEXT", "CARD_RECOGNITION_NOT_CONFIGURED", "CARD_IMAGE_TOO_LARGE"])(
    "等待期间点“重新识别”（原来是 %s）：不发请求，回到原来的失败状态",
    async (code) => {
      const item = await card();
      const api = new FakeApi();
      api.cardText = { status: 422, code };
      const sync = engine(api, { now: T0 });
      await sync.run();
      const failed = await getItem(item.id);
      expect(failed?.state).toBe("transcribe_failed");
      await saveText(context(), "让这个账号收到 429 的一条", T0);
      api.submitError = { ...LIMITED, retryAfter: 40 };
      await sync.run();
      await retryTranscription(item.id);
      await sync.run();
      expect(api.cardCalls).toBe(1);
      expect(await getItem(item.id)).toEqual(failed);
    },
  );

  it("读 /me 收到 429：到期的内容不删，等满后照常补传", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    const me = api.meInfo;
    api.meInfo = { ...LIMITED, retryAfter: 40 };
    const clock = { now: T0 + 7 * DAY_MS };
    const sync = engine(api, clock);
    await sync.run();
    expect(await getItem(item.id)).toEqual(item);
    api.meInfo = me;
    clock.now += 40_000;
    await sync.run();
    expect(api.submits).toHaveLength(1);
    expect(await listDeleted(ALICE, clock.now)).toEqual([]);
  });

  it("到期补传收到 429：不删，标“已到期，等待上传”，等满后在同一次打开里再试", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.submitError = { ...LIMITED, retryAfter: 40 };
    const clock = { now: T0 + 7 * DAY_MS };
    const sync = engine(api, clock);
    await sync.run();
    expect((await getItem(item.id))?.expiry).toBe("waiting");
    api.submitError = null;
    clock.now += 40_000;
    await sync.run();
    expect(await getItem(item.id)).toBeNull();
    expect(await listDeleted(ALICE, clock.now)).toEqual([]);
  });

  it("查回执收到 429：保留“可能已发出”，不重发，等满后再查", async () => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    api.dropResponse = true;
    api.receiptsError = { ...LIMITED, retryAfter: 40 };
    const clock = { now: T0 };
    const sync = engine(api, clock);
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({ maybeSent: true, attempts: 0 });
    clock.now += 40_000;
    await sync.run();
    expect(sync.nextRetryAt()).toBe(clock.now + 40_000);
    api.receiptsError = null;
    clock.now += 40_000;
    await sync.run();
    expect(api.submits).toHaveLength(1);
    expect(await getItem(item.id)).toBeNull();
  });

  it("404 之后分辨“展会还是客户被删”时收到 429：先不标被删除", async () => {
    const item = await saveText(
      { ...context(), target: { kind: "lead", leadId: "l", conversationId: "c", leadName: null } },
      "x",
      T0,
    );
    const api = new FakeApi();
    api.submitError = { status: 404 };
    api.notesConversation = async () => {
      throw { ...LIMITED, retryAfter: 40 };
    };
    const sync = engine(api, { now: T0 });
    await sync.run();
    expect(await getItem(item.id)).toEqual(item);
    expect(sync.nextRetryAt()).toBe(T0 + 40_000);
  });

  it("只挡收到 429 的那个账号：换成别人登录照常上传", async () => {
    await saveText(context(ALICE), "a", T0);
    const api = new FakeApi();
    api.submitError = { ...LIMITED, retryAfter: 40 };
    let user = ALICE;
    const sync = engine(api, { now: T0 }, () => user);
    await sync.run();
    const other = await saveText(context(BOB), "b", T0);
    api.submitError = null;
    api.meInfo = { userId: BOB, epoch: "e1", teamId: "team-a" };
    user = BOB;
    await sync.run();
    expect(await getItem(other.id)).toBeNull();
  });
});

describe("被网关或代理掐断（408、499）：没有明确结果，自动再试（EA-CLOUD-06）", () => {
  const CUT = [408, 499];
  const audio = () => new Blob(["abc"], { type: "audio/webm" });
  const voice = (at = T0) => saveRecording(context(), audio(), 3000, at);
  const card = (at = T0) => saveCard(context(), new Blob(["photo"], { type: "image/jpeg" }), at);
  const row = async (id: string, now: number) =>
    syncRow((await getItem(id))!, { now, online: true, inFlight: null });
  const toLead = () => ({
    ...context(),
    target: { kind: "lead" as const, leadId: "l", conversationId: "c", leadName: null },
  });

  it.each([
    [0, "unclear"],
    [408, "unclear"],
    [499, "unclear"],
    [500, "unclear"],
    [502, "unclear"],
    [503, "unclear"],
    [504, "unclear"],
    [400, "rejected"],
    [403, "rejected"],
    [409, "rejected"],
    [413, "rejected"],
    [415, "rejected"],
    [422, "rejected"],
    [498, "rejected"],
    [401, "auth"],
    [404, "not_found"],
    [429, "limited"],
  ])("classify：状态 %i 归为 %s", (status, kind) => {
    expect(classify({ status })).toBe(kind);
  });

  it("classify：带错误码的仍按原来的规则（两种成员标识、账号换了、没发出），不是对象按没有回应", () => {
    expect(classify({ status: 409, code: "MEMBERSHIP_EPOCH_MISMATCH" })).toBe("blocked");
    expect(classify({ status: 403, code: "TEAM_MEMBERSHIP_REVOKED" })).toBe("blocked");
    expect(classify({ status: 401, code: "ACCOUNT_CHANGED" })).toBe("auth");
    expect(classify({ status: 0, code: "CANCELLED" })).toBe("auth");
    // 掐断的回答即使带了错误码也一样：408、499 不是服务器对这条内容的判断。
    expect(classify({ status: 499, code: "X" })).toBe("unclear");
    expect(classify(null)).toBe("unclear");
    expect(classify(new Error("boom"))).toBe("unclear");
  });

  it.each(CUT)(
    "录音上传收到 %i：留在手机上，显示“上传失败”，按 5 秒、30 秒、2 分钟、10 分钟自动再试；不变成“转写失败”，之后传成功只有一条",
    async (status) => {
      const item = await voice();
      const api = new FakeApi();
      api.transcript = { status };
      const clock = { now: T0 };
      const sync = engine(api, clock);
      let calls = 0;
      for (const wait of [5_000, 30_000, 120_000, 600_000, 600_000]) {
        await sync.run();
        calls += 1;
        expect(api.transcribeCalls).toBe(calls);
        const after = await getItem(item.id);
        expect(after).toMatchObject({
          state: "saved",
          attempts: calls,
          transcribeFailure: null,
          rejectReason: null,
          text: null,
          maybeSent: false,
          expiry: null,
        });
        expect(after?.lastFailure?.code).toBe(`HTTP_${status}`);
        expect(await readAudio(after!)).not.toBeNull();
        const shown = await row(item.id, clock.now);
        expect(shown.chip.text).toBe(`上传失败 ${calls} 次`);
        expect(`${shown.chip.text} ${shown.detail}`).not.toMatch(/转写失败|无法上传/);
        expect(countsOf(await listItems(ALICE), false)).toMatchObject({ pending: 1, rejected: 0 });
        expect(sync.nextRetryAt()).toBe(clock.now + wait);
        // 退避没到不发；到了自己再试（不用点“立即同步”）。
        clock.now += wait - 1;
        await sync.run();
        expect(api.transcribeCalls).toBe(calls);
        clock.now += 1;
      }
      api.transcript = "转写文字";
      await sync.run();
      expect(await listItems(ALICE)).toEqual([]);
      expect(api.submits.map((s) => s.id)).toEqual([item.id]);
      expect([...api.stored.keys()]).toEqual([item.id]);
      expect(await listDeleted(ALICE, clock.now)).toEqual([]);
    },
  );

  it.each(CUT)(
    "到期的录音补传收到 %i：不删除、不进清单，“已到期，等待上传”，还没到再试的时间不再试；之后传成功只有一条",
    async (status) => {
      const item = await voice();
      const api = new FakeApi();
      api.transcript = { status };
      const clock = { now: T0 + 7 * DAY_MS + 1 };
      const sync = engine(api, clock);
      await sync.run();
      const waiting = await getItem(item.id);
      expect(waiting).toMatchObject({ state: "saved", expiry: "waiting", transcribeFailure: null });
      expect(await readAudio(waiting!)).not.toBeNull();
      expect(await listDeleted(ALICE, clock.now)).toEqual([]);
      expect((await row(item.id, clock.now)).chip.text).toBe("已到期，等待上传");
      await sync.run();
      expect(api.transcribeCalls).toBe(1); // 还在等 5 秒的退避（和没有回应、5xx 一样）
      expect(await getItem(item.id)).not.toBeNull();

      api.transcript = "转写文字";
      sync.newOpen();
      await sync.run();
      expect(await listItems(ALICE)).toEqual([]);
      expect(api.submits.map((s) => s.id)).toEqual([item.id]);
      expect([...api.stored.keys()]).toEqual([item.id]);
      expect(await listDeleted(ALICE, clock.now)).toEqual([]);
    },
  );

  it.each(CUT)(
    "名片上传收到 %i：照片留着，自动再试，不变成“识别失败”；到期补传也不删",
    async (status) => {
      const item = await card();
      const api = new FakeApi();
      api.cardText = { status };
      const clock = { now: T0 };
      const sync = engine(api, clock);
      await sync.run();
      const after = await getItem(item.id);
      expect(after).toMatchObject({ state: "saved", attempts: 1, transcribeFailure: null });
      expect(await readAudio(after!)).not.toBeNull();
      expect(sync.nextRetryAt()).toBe(T0 + 5_000);

      // 同一张照片到期以后（新的一次打开）补传又被掐断：不删。
      clock.now = T0 + 7 * DAY_MS;
      const later = engine(api, clock);
      await later.run();
      const waiting = await getItem(item.id);
      expect(waiting).toMatchObject({ state: "saved", expiry: "waiting" });
      expect(await readAudio(waiting!)).not.toBeNull();
      expect(await listDeleted(ALICE, clock.now)).toEqual([]);
      api.cardText = "Lena Vogt";
      await later.run({ manual: true });
      expect(await listItems(ALICE)).toEqual([]);
      expect([...api.stored.keys()]).toEqual([item.id]);
      expect(await listDeleted(ALICE, clock.now)).toEqual([]);
    },
  );

  it.each(CUT)(
    "提交文字收到 %i、服务器没有存下：按编号查回执，没查到就留着再试，用同一个编号，最后只有一条",
    async (status) => {
      const item = await saveText(context(), "x", T0);
      const api = new FakeApi();
      api.submitError = { status };
      const clock = { now: T0 };
      const sync = engine(api, clock);
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({
        state: "saved",
        attempts: 1,
        rejectReason: null,
        maybeSent: false,
      });
      expect(sync.nextRetryAt()).toBe(T0 + 5_000);
      api.submitError = null;
      clock.now = T0 + 5_000;
      await sync.run();
      expect(api.submits.map((s) => s.id)).toEqual([item.id, item.id]);
      expect([...api.stored.keys()]).toEqual([item.id]);
      expect(await listItems(ALICE)).toEqual([]);
    },
  );

  it.each(CUT)(
    "提交文字收到 %i、服务器其实已经存下：回执查到，按成功删除，不重发",
    async (status) => {
      const item = await saveText(context(), "x", T0);
      const api = new FakeApi();
      const submit = api.submit.bind(api);
      api.submit = async (...args) => {
        await submit(...args);
        throw { status } satisfies SyncError;
      };
      await engine(api, { now: T0 }).run();
      expect(api.submits.map((s) => s.id)).toEqual([item.id]);
      expect(await listItems(ALICE)).toEqual([]);
    },
  );

  it.each(CUT)(
    "提交收到 %i、查回执也没有结果：保留“可能已发出”，下一轮先查、不重发",
    async (status) => {
      const item = await saveText(context(), "x", T0);
      const api = new FakeApi();
      const submit = api.submit.bind(api);
      api.submit = async (...args) => {
        await submit(...args);
        throw { status } satisfies SyncError;
      };
      api.receiptsError = { status };
      const sync = engine(api, { now: T0 });
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({ state: "saved", maybeSent: true });
      // 查回执本身又被掐断：这一条这一轮不动，仍然不重发。
      await sync.run({ manual: true });
      expect(await getItem(item.id)).toMatchObject({ state: "saved", maybeSent: true });
      api.receiptsError = null;
      await sync.run({ manual: true });
      expect(api.submits).toHaveLength(1);
      expect(await listItems(ALICE)).toEqual([]);
    },
  );

  it.each(CUT)(
    "到期的文字补传，提交收到 %i：没有明确结果——回执查不了就等待；查到没入库也不删，之后用同一个编号再提交",
    async (status) => {
      const now = T0 + 7 * DAY_MS;
      const waits = await saveText(context(), "查不了", T0);
      const api = new FakeApi();
      api.submitError = { status };
      api.receiptsError = { status: 0 };
      await engine(api, { now }).run();
      expect(await getItem(waits.id)).toMatchObject({ expiry: "waiting", maybeSent: true });
      expect(await listDeleted(ALICE, now)).toEqual([]);

      // 回执明确说没入库：只说明这一次没传到，不是服务器不要它，所以不删（PO 2026-12-31）。
      api.receiptsError = null;
      await engine(api, { now }).run();
      expect(await getItem(waits.id)).toMatchObject({ expiry: "waiting", maybeSent: false });
      expect(await listDeleted(ALICE, now)).toEqual([]);

      api.submitError = null;
      await engine(api, { now }).run();
      expect(await listItems(ALICE)).toEqual([]);
      expect([...api.stored.keys()]).toEqual([waits.id]);
      expect(await listDeleted(ALICE, now)).toEqual([]);
    },
  );

  it.each(CUT)("读随手记会话收到 %i：内容留着，按退避再试", async (status) => {
    const item = await saveText(context(), "x", T0);
    const api = new FakeApi();
    const notes = api.notesConversation.bind(api);
    api.notesConversation = async () => {
      throw { status };
    };
    const clock = { now: T0 };
    const sync = engine(api, clock);
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({ state: "saved", attempts: 1, maybeSent: false });
    expect(api.submits).toEqual([]);
    api.notesConversation = notes;
    clock.now = T0 + 5_000;
    await sync.run();
    expect(await listItems(ALICE)).toEqual([]);
  });

  it.each(CUT)(
    "404 之后分辨“展会还是客户被删”时收到 %i：读不清，先不标被删除，留到下一轮",
    async (status) => {
      const item = await saveText(toLead(), "x", T0);
      const api = new FakeApi();
      api.submitError = { status: 404 };
      api.notesConversation = async () => {
        throw { status };
      };
      const sync = engine(api, { now: T0 });
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({
        state: "saved",
        attempts: 1,
        rejectReason: null,
      });
      expect(sync.nextRetryAt()).toBe(T0 + 5_000);
    },
  );

  it.each([400, 413, 415, 422])(
    "别的 4xx 不变：录音上传收到 %i 仍是“转写失败”，不自动再试；到期补传仍然删除并记清单",
    async (status) => {
      const item = await voice();
      const api = new FakeApi();
      api.transcript = { status };
      const sync = engine(api, { now: T0 });
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({
        state: "transcribe_failed",
        transcribeFailure: "failed",
        attempts: 0,
      });
      expect((await row(item.id, T0)).chip.text).toBe("转写失败");
      expect(sync.nextRetryAt()).toBeNull();
      await sync.run({ manual: true });
      expect(api.transcribeCalls).toBe(1);

      const now = T0 + 7 * DAY_MS;
      await engine(api, { now }).run();
      expect(await getItem(item.id)).toBeNull();
      expect((await listDeleted(ALICE, now)).map((e) => e.reason)).toEqual(["expired"]);
    },
  );
});

/**
 * PO 2026-12-31：掐断或暂时失败（408、499、5xx、没有回应、超时）永远不是删除手机上内容的理由；
 * 只有服务器明确不收，或满 30 天，才删除并记清单。
 */
describe("到期的内容碰到掐断或暂时失败：不删（EA-CLOUD-06）", () => {
  const CUTS: SyncError[] = [
    { status: 0, code: "NETWORK" },
    { status: 0, code: "TIMEOUT" },
    ...[408, 499, 500, 502, 503, 504].map((status) => ({ status })),
  ];
  const DUE = T0 + 7 * DAY_MS;
  const shown = async (id: string, now: number) =>
    syncRow((await getItem(id))!, { now, online: true, inFlight: null });
  const saveVoice = () =>
    saveRecording(context(), new Blob(["abc"], { type: "audio/webm" }), 3000, T0);

  it.each(CUTS)(
    "读 /me 失败（$status $code）：这一轮不删、不算试过；同一次打开的下一轮读到了就补传",
    async (error) => {
      const item = await saveText(context(), "x", T0);
      const api = new FakeApi();
      const ok = api.meInfo;
      api.meInfo = error;
      const sync = engine(api, { now: DUE });
      await sync.run();
      await sync.run();
      expect(await getItem(item.id)).toEqual(item);
      expect(await listDeleted(ALICE, DUE)).toEqual([]);
      expect(api.submits).toEqual([]);
      const row = await shown(item.id, DUE);
      expect(row.chip.text).toBe("已到期，等待上传");
      expect(row.detail).toContain("最晚");

      api.meInfo = ok;
      await sync.run();
      expect([...api.stored.keys()]).toEqual([item.id]);
      expect(await listItems(ALICE)).toEqual([]);
      expect(await listDeleted(ALICE, DUE)).toEqual([]);
    },
  );

  it.each(CUTS)(
    "录音已转写、提交失败（$status $code）、回执说没入库：文字留着，下次用同一个编号再提交，不重新转写",
    async (error) => {
      const item = await saveVoice();
      const api = new FakeApi();
      api.submitError = error;
      const sync = engine(api, { now: DUE });
      await sync.run();
      await sync.run(); // 还在等 5 秒的退避
      expect(api.submits).toHaveLength(1);
      expect(await getItem(item.id)).toMatchObject({
        state: "saved",
        text: "转写文字",
        expiry: "waiting",
        maybeSent: false,
      });
      expect((await shown(item.id, DUE)).chip.text).toBe("已到期，等待上传");
      expect(await listDeleted(ALICE, DUE)).toEqual([]);

      api.submitError = null;
      await sync.run({ manual: true });
      expect(api.transcribeCalls).toBe(1);
      expect(api.submits.map((submit) => submit.id)).toEqual([item.id, item.id]);
      expect([...api.stored.keys()]).toEqual([item.id]);
      expect(await listItems(ALICE)).toEqual([]);
      expect(await listDeleted(ALICE, DUE)).toEqual([]);
    },
  );

  it.each(CUTS)("提交和查回执都失败（$status $code）：不删，保持“可能已发出”", async (error) => {
    const item = await saveVoice();
    const api = new FakeApi();
    api.submitError = error;
    api.receiptsError = error;
    await engine(api, { now: DUE }).run();
    expect(await getItem(item.id)).toMatchObject({
      text: "转写文字",
      expiry: "waiting",
      maybeSent: true,
    });
    expect(await listDeleted(ALICE, DUE)).toEqual([]);
  });

  it("服务器没有配置名片识别：到期的照片不删，配置好以后补传成功", async () => {
    const photo = new Blob(["jpg"], { type: "image/jpeg" });
    const item = await saveCard(context(), photo, T0);
    const api = new FakeApi();
    api.cardText = { status: 422, code: "CARD_RECOGNITION_NOT_CONFIGURED" };
    // 到期之前已经失败过一次（“识别失败”），到期以后再试还是没有配置。
    await engine(api, { now: T0 }).run();
    expect((await getItem(item.id))?.state).toBe("transcribe_failed");
    const sync = engine(api, { now: DUE });
    await sync.run();
    const kept = await getItem(item.id);
    expect(kept?.expiry).toBe("waiting");
    expect(await readAudio(kept!)).not.toBeNull();
    expect((await shown(item.id, DUE)).chip.text).toBe("已到期，等待上传");
    expect(await listDeleted(ALICE, DUE)).toEqual([]);

    api.cardText = "Lena Vogt";
    sync.newOpen();
    await sync.run();
    expect([...api.stored.keys()]).toEqual([item.id]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("明确的回答照旧删除：照片没认出文字、提交被拒绝（422）、内容存下以后换过成员身份", async () => {
    const photo = new Blob(["jpg"], { type: "image/jpeg" });
    await saveCard(context(), photo, T0);
    const api = new FakeApi();
    api.cardText = { status: 422, code: "CARD_NO_TEXT" };
    await engine(api, { now: DUE }).run();
    await saveText(context(), "x", T0);
    api.submitError = { status: 422 };
    await engine(api, { now: DUE }).run();
    await saveText(context(ALICE, "旧的身份"), "y", T0);
    await engine(api, { now: DUE }).run();
    expect(await listItems(ALICE)).toEqual([]);
    expect((await listDeleted(ALICE, DUE)).map((entry) => entry.reason).sort()).toEqual([
      "expired",
      "expired",
      "unuploadable_expired",
    ]);
  });

  it("30 天硬上限照旧：一直读不到 /me、一直提交失败、一直没有配置识别的，满 30 天都删除并记清单", async () => {
    const api = new FakeApi();
    const clock = { now: DUE };
    const sync = engine(api, clock);
    await saveVoice();
    await saveCard(context(), new Blob(["jpg"], { type: "image/jpeg" }), T0);
    api.submitError = { status: 504 };
    api.cardText = { status: 422, code: "CARD_RECOGNITION_NOT_CONFIGURED" };
    await sync.run();
    api.meInfo = { status: 499 };
    await saveText(context(), "x", T0);
    clock.now = T0 + 30 * DAY_MS - 1;
    await sync.runExpiry();
    await sync.run();
    expect(await listItems(ALICE)).toHaveLength(3);
    clock.now = T0 + 30 * DAY_MS;
    await sync.runExpiry();
    expect(await listItems(ALICE)).toEqual([]);
    expect((await listDeleted(ALICE, clock.now)).map((entry) => entry.reason)).toEqual([
      "hard_limit",
      "hard_limit",
      "hard_limit",
    ]);
  });
});

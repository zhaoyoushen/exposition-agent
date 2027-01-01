/**
 * 新内容先传（EA-M1A-02）：上传途中新存的接着传；没到期的在前、到期的在后，到期的也都轮得到。
 * IndexedDB 用 fake-indexeddb，时钟、网络、当前账号全部注入。
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDatabaseForTests } from "./db";
import {
  getItem,
  listDeleted,
  listItems,
  markBlocked,
  markRejected,
  markTranscribeFailed,
  retryTranscription,
  saveRecording,
  saveText,
} from "./store";
import { SyncEngine, type MeInfo, type SyncApi, type SyncDeps, type SyncError } from "./sync";
import { DAY_MS } from "./time";
import type { CaptureContext } from "./types";

const NOW = Date.parse("2026-03-12T09:00:00Z");
const ALICE = "alice";
const BOB = "bob";

const context = (owner = ALICE, epoch = "e1"): CaptureContext => ({
  ownerUserId: owner,
  teamId: "team-a",
  teamName: "展位团队",
  membershipEpoch: epoch,
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
});

/** 记下每次提交的文字；`onSubmit` 在请求途中执行（抛出的就是这次的失败）。 */
class Server implements SyncApi {
  epoch = "e1";
  meError: SyncError | null = null;
  meCalls = 0;
  sent: string[] = [];
  stored = new Map<string, string>();
  onSubmit: (text: string) => Promise<void> | void = () => {};
  onTranscribe: () => Promise<string> | string = () => "转写文字";
  receiptCalls = 0;
  /** 查回执途中执行，抛出的就是这次的失败。 */
  onReceipts: () => Promise<void> | void = () => {};
  async me(owner: string): Promise<MeInfo> {
    this.meCalls += 1;
    if (this.meError) throw this.meError;
    return { userId: owner, epoch: this.epoch, teamId: "team-a" };
  }
  async notesConversation() {
    return "notes-1";
  }
  async transcribe() {
    return this.onTranscribe();
  }
  async recognizeCard() {
    return "名片";
  }
  async submit(_conversation: string, body: Parameters<SyncApi["submit"]>[1]) {
    this.sent.push(body.content);
    await this.onSubmit(body.content);
    expect(this.stored.has(body.client_message_id)).toBe(false); // 没有存两次
    this.stored.set(body.client_message_id, body.content);
  }
  async receipts(ids: string[]) {
    this.receiptCalls += 1;
    await this.onReceipts();
    return ids.filter((id) => this.stored.has(id));
  }
}

const NO_ANSWER: SyncError = { status: 0, code: "NETWORK" };

function setup(options: Partial<SyncDeps> = {}) {
  const api = new Server();
  const clock = { now: NOW };
  const session = { user: ALICE as string | null };
  const sync = new SyncEngine({
    api,
    sessionUser: () => session.user,
    now: () => clock.now,
    ...options,
  });
  return { api, clock, session, sync };
}

/** 存下 `count` 条已经到期（8 天前）的内容，文字是“到期 1”“到期 2”…… */
async function saveExpired(count: number) {
  for (let n = 1; n <= count; n += 1)
    await saveText(context(), `到期 ${n}`, NOW - 8 * DAY_MS + n * 1000);
}
const expiredTexts = (count: number) => Array.from({ length: count }, (_, n) => `到期 ${n + 1}`);

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  await resetDatabaseForTests();
});
afterEach(resetDatabaseForTests);

describe("上传途中新存的内容（EA-M1A-02）", () => {
  it("上一条一结束就接着传，不用再等一次同步", async () => {
    const { api, sync } = setup();
    await saveText(context(), "第一条", NOW);
    api.onSubmit = async (text) => {
      if (text !== "第一条") return;
      await saveText(context(), "第二条", NOW + 1);
      void sync.run(); // 页面存下以后会这样叫一次
    };
    await sync.run();
    expect(api.sent).toEqual(["第一条", "第二条"]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("录音转写途中存下的也一样", async () => {
    const { api, sync } = setup();
    await saveRecording(context(), new Blob(["a"], { type: "audio/webm" }), 1000, NOW);
    api.onTranscribe = async () => {
      await saveText(context(), "下一位", NOW + 1);
      void sync.run();
      return "录音的文字";
    };
    await sync.run();
    expect(api.sent).toEqual(["录音的文字", "下一位"]);
  });

  it("最后一次读清单以后、这一轮结束以前存下的：马上再跑一轮", async () => {
    let late = true;
    const { api, sync } = setup({
      lock: async (work) => {
        await work();
        if (late) {
          late = false;
          await saveText(context(), "第二条", NOW + 1);
          void sync.run();
        }
        return true;
      },
    });
    await saveText(context(), "第一条", NOW);
    await sync.run();
    expect(api.sent).toEqual(["第一条", "第二条"]);
  });

  it("没到期的之间仍按存下的时间从早到晚，新存的不插到前面", async () => {
    const { api, sync } = setup();
    for (const [n, text] of ["一", "二", "三"].entries()) await saveText(context(), text, NOW + n);
    api.onSubmit = async (text) => {
      if (text === "一") await saveText(context(), "四", NOW + 10);
    };
    await sync.run();
    expect(api.sent).toEqual(["一", "二", "三", "四"]);
  });

  it("途中被移除又重新加入，之后存下的：重新读 /me 再比较，不错标“无法上传”", async () => {
    const { api, sync } = setup();
    await saveText(context(), "旧身份", NOW);
    api.onSubmit = async (text) => {
      if (text !== "旧身份") return;
      api.epoch = "e2";
      await saveText(context(ALICE, "e2"), "新身份", NOW + 1);
    };
    await sync.run();
    expect(api.sent).toEqual(["旧身份", "新身份"]);
    expect(api.meCalls).toBe(2);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("途中换了账号：两个账号新存的都不发出去，原样留着", async () => {
    const { api, session, sync } = setup();
    await saveText(context(), "A 的第一条", NOW);
    api.onSubmit = async () => {
      await saveText(context(), "A 的第二条", NOW + 1);
      await saveText(context(BOB), "B 的", NOW + 2);
      session.user = BOB;
    };
    await sync.run();
    expect(api.sent).toEqual(["A 的第一条"]);
    expect(await listItems(ALICE)).toHaveLength(1);
    expect(await listItems(BOB)).toHaveLength(1);
  });

  it("途中叫停：新存的不发，恢复以后才发", async () => {
    const { api, sync } = setup();
    await saveText(context(), "第一条", NOW);
    let stopping: Promise<void> | null = null;
    api.onSubmit = async (text) => {
      if (text !== "第一条") return;
      await saveText(context(), "第二条", NOW + 1);
      void sync.run();
      stopping = sync.stop();
    };
    await sync.run();
    await stopping;
    expect(api.sent).toEqual(["第一条"]);
    sync.resume();
    await sync.run();
    expect(api.sent).toEqual(["第一条", "第二条"]);
  });

  it("途中叫停、不等就恢复，再存一条：旧的一轮作废以后马上另跑一轮，不丢这次要求", async () => {
    const { api, sync } = setup();
    await saveText(context(), "第一条", NOW);
    const me = api.me.bind(api);
    let first = true;
    api.me = async (owner) => {
      if (first) {
        first = false;
        await sync.stop({ wait: false });
        sync.resume();
        await saveText(context(), "第二条", NOW + 1);
        void sync.run();
      }
      return me(owner);
    };
    await sync.run();
    expect(api.sent).toEqual(["第一条", "第二条"]);
  });

  it("途中换成别的账号：旧的一轮结束以后，马上传新账号自己的", async () => {
    const { api, session, sync } = setup();
    await saveText(context(), "A 的第一条", NOW);
    await saveText(context(), "A 的第二条", NOW + 1);
    await saveText(context(BOB), "B 的", NOW + 2);
    api.onSubmit = (text) => {
      if (text !== "A 的第一条") return;
      session.user = BOB;
      void sync.run();
    };
    await sync.run();
    expect(api.sent).toEqual(["A 的第一条", "B 的"]);
    expect((await listItems(ALICE)).map((item) => item.text)).toContain("A 的第二条");
  });

  it("途中点了“重新转写”的录音：这一轮里就再传", async () => {
    const { api, sync } = setup();
    const audio = await saveRecording(context(), new Blob(["a"]), 1000, NOW);
    await saveText(context(), "第二条", NOW + 1);
    api.onTranscribe = () => "";
    api.onSubmit = async (text) => {
      if (text !== "第二条") return;
      expect((await getItem(audio.id))?.state).toBe("transcribe_failed");
      api.onTranscribe = () => "这次认出来了";
      await retryTranscription(audio.id);
      void sync.run();
    };
    await sync.run();
    expect(api.sent).toEqual(["第二条", "这次认出来了"]);
  });

  it("一直没有回应、退避在途中就满了：同一轮不反复试同一条", async () => {
    const { api, clock, sync } = setup();
    await saveText(context(), "一", NOW);
    await saveText(context(), "二", NOW + 1);
    api.onSubmit = () => {
      clock.now += 60_000;
      throw NO_ANSWER;
    };
    await sync.run();
    expect(api.sent).toEqual(["一", "二"]);
  });
});

describe("手机上有到期的内容（EA-M1A-02）", () => {
  it.each([1, 5, 20])("%i 条到期：新内容先传，到期的随后都轮到", async (count) => {
    const { api, sync } = setup();
    await saveExpired(count);
    await saveText(context(), "新的 1", NOW - 2);
    await saveText(context(), "新的 2", NOW - 1);
    await sync.run();
    expect(api.sent).toEqual(["新的 1", "新的 2", ...expiredTexts(count)]);
    expect(await listItems(ALICE)).toEqual([]);
    expect(await listDeleted(ALICE, NOW)).toEqual([]);
  });

  it.each([1, 5, 20])("%i 条到期，正在传第一条时存下新的：只等这一条", async (count) => {
    const { api, sync } = setup();
    await saveExpired(count);
    api.onSubmit = async (text) => {
      if (text !== "到期 1") return;
      await saveText(context(), "新的", NOW);
      void sync.run();
    };
    await sync.run();
    expect(api.sent).toEqual(["到期 1", "新的", ...expiredTexts(count).slice(1)]);
  });

  it("新内容没传上：退避满了，只再等一条到期的就重试，不等 20 条都轮完", async () => {
    const { api, clock, sync } = setup();
    await saveExpired(20);
    await saveText(context(), "新的", NOW);
    let failed = false;
    api.onSubmit = (text) => {
      clock.now += 6_000;
      if (text !== "新的" || failed) return;
      failed = true;
      throw NO_ANSWER;
    };
    await sync.run();
    expect(api.sent.slice(0, 3)).toEqual(["新的", "到期 1", "新的"]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("新内容一直传不上、每次都等到超时：到期的仍然每条都轮到，这一轮会结束", async () => {
    const { api, clock, sync } = setup();
    await saveExpired(20);
    for (let n = 0; n < 5; n += 1) await saveText(context(), `新的 ${n}`, NOW + n);
    api.onSubmit = (text) => {
      if (text.startsWith("到期")) return;
      clock.now += 700_000; // 比最长的退避（10 分钟）还久：每次轮完都又可以试了
      throw NO_ANSWER;
    };
    await sync.run();
    expect(api.sent.filter((text) => text.startsWith("到期"))).toEqual(expiredTexts(20));
    expect((await listItems(ALICE)).map((item) => item.text)).toHaveLength(5);
  });

  it("“立即同步”：等待上传的到期内容再试一次，不会在这一轮里反复试", async () => {
    const { api, sync } = setup();
    await saveExpired(2);
    api.onSubmit = () => {
      throw NO_ANSWER;
    };
    await sync.run();
    await sync.run();
    expect(api.sent).toEqual(["到期 1", "到期 2"]);
    await saveText(context(), "新的", NOW);
    await sync.run({ manual: true });
    expect(api.sent.slice(2)).toEqual(["新的", "到期 1", "到期 2"]);
    expect(await listItems(ALICE)).toHaveLength(3); // 没有回应不是删除的理由
  });

  it("“无法上传”的到期删除不排在上传后面；读不到 /me 时也照常删", async () => {
    const { api, sync } = setup();
    const refused = await saveText(context(), "被拒绝的", NOW - 8 * DAY_MS);
    await markRejected(refused.id, "server", "HTTP_422");
    const removed = await saveText(context(), "被移除的", NOW - 8 * DAY_MS);
    await markBlocked(removed.id, { reason: "revoked", rejoined: false });
    await saveText(context(), "新的", NOW);
    api.onSubmit = async () => {
      expect(await listDeleted(ALICE, NOW)).toHaveLength(2);
    };
    await sync.run();
    expect(api.sent).toEqual(["新的"]);

    const again = await saveText(context(), "又一条被拒绝的", NOW - 8 * DAY_MS);
    await markRejected(again.id, "server", "HTTP_422");
    await saveExpired(1);
    api.meError = NO_ANSWER;
    await sync.run();
    expect((await listDeleted(ALICE, NOW)).map((entry) => entry.reason)).toEqual(
      Array(3).fill("unuploadable_expired"),
    );
    expect((await listItems(ALICE)).map((item) => item.text)).toEqual(["到期 1"]);
  });
});

describe("同一位客户、同一组名片保持先后（EA-M1A-02）", () => {
  const lead = (id: string): CaptureContext => ({
    ...context(),
    target: { kind: "lead", leadId: id, conversationId: `talk-${id}`, leadName: null },
  });
  const group = (id: string): CaptureContext => ({ ...context(), captureGroupId: id });
  const OLD = NOW - 8 * DAY_MS;

  it.each([
    ["同一位客户", lead("a")],
    ["同一组名片", group("g")],
  ])("%s：更早的一条到期了、还没试过，新的跟在它后面；别的新内容照样先传", async (_, same) => {
    const { api, sync } = setup();
    await saveExpired(5);
    await saveText(same, "早的", OLD + 60_000);
    await saveText(same, "晚的", NOW);
    await saveText(same, "再晚的", NOW + 1);
    await saveText(lead("b"), "别的客户", NOW + 2);
    await sync.run();
    expect(api.sent).toEqual(["别的客户", "早的", "晚的", "再晚的", ...expiredTexts(5)]);
  });

  it("更早的一条正在传时存下同一位客户的：等它传完，不越过", async () => {
    const { api, sync } = setup();
    await saveText(lead("a"), "早的", NOW);
    api.onSubmit = async (text) => {
      if (text !== "早的") return;
      await saveText(lead("a"), "晚的", NOW + 1);
      void sync.run();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(api.sent).toEqual(["早的"]);
    };
    await sync.run();
    expect(api.sent).toEqual(["早的", "晚的"]);
  });

  it.each([
    ["没到期", NOW - 1000],
    ["到期", OLD],
  ])("更早的一条（%s）这一轮试过、没传上：后面的可以先传", async (_, at) => {
    const { api, sync } = setup();
    await saveText(lead("a"), "早的", at);
    await saveText(lead("a"), "晚的", NOW);
    api.onSubmit = (text) => {
      if (text === "早的") throw NO_ANSWER;
    };
    await sync.run();
    expect(api.sent).toEqual(["早的", "晚的"]);
    expect((await listItems(ALICE)).map((item) => item.text)).toEqual(["早的"]);
  });

  it("更早的是“转写失败”“被拒绝”“无法上传”：不算没传完，不挡后面的", async () => {
    const { api, sync } = setup();
    const failed = await saveRecording(lead("a"), new Blob(["a"]), 1000, NOW - 3000);
    await markTranscribeFailed(failed.id, "failed");
    const rejected = await saveText(lead("a"), "被拒绝的", NOW - 2000);
    await markRejected(rejected.id, "server", "HTTP_422");
    const blocked = await saveText(lead("a"), "被移除的", NOW - 1000);
    await markBlocked(blocked.id, { reason: "revoked", rejoined: false });
    await saveText(lead("a"), "晚的", NOW);
    await sync.run();
    expect(api.sent).toEqual(["晚的"]);
    expect(await listItems(ALICE)).toHaveLength(3);
  });
});

describe("查回执没有结果时，新内容照样传（EA-M1A-02）", () => {
  const SUBMIT_MS = 15_000;
  const RECEIPTS_MS = 8_000;
  const oldTexts = ["旧 1", "旧 2", "旧 3", "旧 4", "旧 5"];
  const texts = async () => (await listItems(ALICE)).map((item) => item.text);

  /** 5 条旧内容，每次提交都等到超时；查回执等 8 秒没有回应（`hang`），或马上回 503。 */
  async function fiveStuck(expired: boolean, receipts: "hang" | "503") {
    const made = setup();
    const { api, clock, sync } = made;
    const start = expired ? NOW - 8 * DAY_MS : NOW - 60_000;
    for (const [n, text] of oldTexts.entries()) await saveText(context(), text, start + n * 1000);
    const at = { saved: 0, sent: 0 };
    const saveNew = async () => {
      at.saved = clock.now;
      await saveText(context(), "新的", clock.now);
      void sync.run();
    };
    api.onSubmit = (text) => {
      if (text === "新的") {
        at.sent = clock.now;
        return;
      }
      clock.now += SUBMIT_MS;
      throw NO_ANSWER;
    };
    api.onReceipts = () => {
      if (receipts === "503") throw { status: 503 } satisfies SyncError;
      clock.now += RECEIPTS_MS;
      throw NO_ANSWER;
    };
    return { ...made, at, saveNew };
  }

  describe.each([
    ["没到期", false],
    ["到期", true],
  ])("5 条旧内容（%s）", (_, expired) => {
    it.each(["hang", "503"] as const)("传第一条时存下新的（回执 %s）", async (receipts) => {
      const { api, sync, at, saveNew } = await fiveStuck(expired, receipts);
      const submit = api.onSubmit;
      api.onSubmit = async (text) => {
        if (text === "旧 1") await saveNew();
        return submit(text);
      };
      await sync.run();
      // 到期的：只等正在传的那一条。没到期的：仍按存下的先后，每条旧的各等一次。
      expect(api.sent).toEqual(
        expired ? ["旧 1", "新的", ...oldTexts.slice(1)] : [...oldTexts, "新的"],
      );
      const each = SUBMIT_MS + (receipts === "hang" ? RECEIPTS_MS : 0);
      expect(at.sent - at.saved).toBe(each * (expired ? 1 : 5));
      expect(await texts()).toEqual(oldTexts);
    });

    it.each(["hang", "503"] as const)("旧的都试过以后存下新的（回执 %s）", async (receipts) => {
      const { api, clock, sync, at, saveNew } = await fiveStuck(expired, receipts);
      await sync.run();
      expect(api.sent).toEqual(oldTexts);
      clock.now += 60_000;
      await saveNew();
      await sync.run();
      expect(api.sent).toEqual([...oldTexts, "新的"]); // 旧的没有重发
      expect(at.sent - at.saved).toBe(receipts === "hang" ? RECEIPTS_MS : 0);
      expect(await texts()).toEqual(oldTexts);
    });
  });

  /** 一条“可能已发出”的（`stored`：其实已经入库，只是没收到回答）；之后的提交都正常。 */
  async function oneMaybeSent(stored: boolean, target = context()) {
    const made = setup();
    const old = await saveText(target, "旧的", NOW);
    made.api.onSubmit = () => {
      throw NO_ANSWER;
    };
    made.api.onReceipts = () => {
      throw NO_ANSWER;
    };
    await made.sync.run();
    expect((await getItem(old.id))?.maybeSent).toBe(true);
    if (stored) made.api.stored.set(old.id, "旧的");
    made.api.onSubmit = () => {};
    made.api.receiptCalls = 0;
    return { ...made, old };
  }

  it("“可能已发出”的，epoch 变了也先不标“无法上传”；查到已入库就按成功删除", async () => {
    const { api, sync, old } = await oneMaybeSent(true);
    api.epoch = "e2";
    await sync.run();
    expect(await getItem(old.id)).toMatchObject({ maybeSent: true, blocked: null });
    api.onReceipts = () => {};
    await sync.run();
    expect(await getItem(old.id)).toBeNull();
    expect(api.sent).toEqual(["旧的"]);
  });

  it("“可能已发出”的，epoch 变了；之后查到没入库：这时才标“无法上传”，不重发", async () => {
    const { api, sync, old } = await oneMaybeSent(false);
    api.epoch = "e2";
    api.onReceipts = () => {};
    await sync.run();
    expect((await getItem(old.id))?.blocked).toMatchObject({ reason: "epoch_mismatch" });
    expect(api.sent).toEqual(["旧的"]);
  });

  it.each([
    ["最后没有回应", true],
    ["慢，但是成功", false],
  ])("等回执途中（%s）重新加入并存下的：传上去，不错标“无法上传”", async (_, fails) => {
    const { api, sync } = await oneMaybeSent(true);
    api.onReceipts = async () => {
      api.epoch = "e2";
      await saveText(context(ALICE, "e2"), "新身份", NOW + 1);
      if (fails) throw NO_ANSWER;
    };
    await sync.run();
    expect(api.sent).toEqual(["旧的", "新身份"]);
    expect(await texts()).toEqual(fails ? ["旧的"] : []);
  });

  it("读 /me 途中重新加入并存下的：也一样", async () => {
    const { api, sync } = setup();
    await saveText(context(), "旧身份", NOW);
    const me = api.me.bind(api);
    api.me = async (owner) => {
      const answer = await me(owner);
      if (api.meCalls === 1) {
        api.epoch = "e2";
        await saveText(context(ALICE, "e2"), "新身份", NOW + 1);
      }
      return answer;
    };
    await sync.run();
    expect(api.sent).toEqual(["旧身份", "新身份"]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it.each<[string, SyncError]>([
    ["401", { status: 401 }],
    ["429", { status: 429, retryAfter: 40 }],
    ["换了账号", { status: 0, code: "ACCOUNT_CHANGED" }],
  ])("查回执收到 %s：这一轮照旧结束，什么都不传", async (_, error) => {
    const { api, sync } = await oneMaybeSent(false);
    await saveText(context(), "新的", NOW + 1);
    api.onReceipts = () => {
      throw error;
    };
    await sync.run();
    expect(api.receiptCalls).toBe(1);
    expect(api.sent).toEqual(["旧的"]);
    expect(await texts()).toEqual(["旧的", "新的"]);
  });

  it("等回执途中叫停：什么都不传，恢复以后才传", async () => {
    const { api, sync } = await oneMaybeSent(false);
    await saveText(context(), "新的", NOW + 1);
    let stopping: Promise<void> | null = null;
    api.onReceipts = () => {
      stopping ??= sync.stop();
      throw NO_ANSWER;
    };
    await sync.run();
    await stopping;
    expect(stopping).not.toBeNull();
    expect(api.sent).toEqual(["旧的"]);
    sync.resume();
    await sync.run();
    expect(api.sent).toEqual(["旧的", "新的"]);
  });

  it("这一轮重新走一遍时不重发“可能已发出”的，也不再查；下一轮再查一次", async () => {
    const { api, sync, old } = await oneMaybeSent(true);
    await saveText(context(), "新的 1", NOW + 1);
    api.onSubmit = async (text) => {
      if (text === "新的 1") await saveText(context(), "新的 2", NOW + 2);
    };
    api.meCalls = 0;
    await sync.run();
    expect(api.sent).toEqual(["旧的", "新的 1", "新的 2"]);
    expect(api.meCalls).toBe(2); // 确实重新走了一遍
    expect(api.receiptCalls).toBe(1);
    api.onReceipts = () => {};
    await sync.run();
    expect(api.receiptCalls).toBe(2);
    expect(await getItem(old.id)).toBeNull();
    expect(api.sent).toHaveLength(3);
  });

  it("同一位客户更早的一条“可能已发出”、回执没有回应：后面的可以先传", async () => {
    const lead: CaptureContext = {
      ...context(),
      target: { kind: "lead", leadId: "a", conversationId: "talk-a", leadName: null },
    };
    const { api, sync } = await oneMaybeSent(false, lead);
    await saveText(lead, "晚的", NOW + 1);
    await sync.run();
    expect(api.sent).toEqual(["旧的", "晚的"]);
    expect(await texts()).toEqual(["旧的"]);
  });
});

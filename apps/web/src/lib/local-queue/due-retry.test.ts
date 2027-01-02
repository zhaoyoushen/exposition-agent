/**
 * 页面开着时，到期内容补传没有明确结果就按退避自己再试；“现在就试”（立即同步、恢复联网、重新转写、改为打字）
 * 在一轮途中来也不会丢（EA-M1A-03，架构师 2027-01-01）。
 * IndexedDB 用 fake-indexeddb，时钟、网络、当前账号全部注入。
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetDatabaseForTests } from "./db";
import {
  getItem,
  listAllItems,
  listDeleted,
  listItems,
  markTranscribeFailed,
  replaceWithText,
  retryTranscription,
  saveRecording,
  saveText,
} from "./store";
import { SyncEngine, type RunOptions, type SyncApi, type SyncDeps, type SyncError } from "./sync";
import { DAY_MS, EXPIRY_CHECK_MS, HOUR_MS } from "./time";
import type { CaptureContext, LocalItem } from "./types";

const NOW = Date.parse("2026-03-12T09:00:00Z");
const OLD = NOW - 8 * DAY_MS;
const ALICE = "alice";
const NO_ANSWER: SyncError = { status: 0, code: "NETWORK" };
const BUSY: SyncError = { status: 503 };

const context: CaptureContext = {
  ownerUserId: ALICE,
  teamId: "team-a",
  teamName: "展位团队",
  membershipEpoch: "e1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
};

function setup(options: Partial<SyncDeps> = {}) {
  const clock = { now: NOW };
  const session = { user: ALICE as string | null };
  /** `sent`：每次提交的文字和时刻；`onSubmit`、`onTranscribe` 在请求途中执行，抛出的就是这次的失败。 */
  const server = {
    sent: [] as [string, number][],
    transcribed: 0,
    meCalls: 0,
    meError: null as SyncError | null,
    stored: new Set<string>(),
    onSubmit: (() => {}) as (text: string) => Promise<void> | void,
    onTranscribe: (() => "转写文字") as () => Promise<string> | string,
  };
  const api: SyncApi = {
    me: async (owner) => {
      server.meCalls += 1;
      if (server.meError) throw server.meError;
      return { userId: owner, epoch: "e1", teamId: "team-a" };
    },
    notesConversation: async () => "notes-1",
    transcribe: async () => {
      server.transcribed += 1;
      return server.onTranscribe();
    },
    recognizeCard: async () => "名片",
    submit: async (_conversation, body) => {
      server.sent.push([body.content, (clock.now - NOW) / 1000]);
      await server.onSubmit(body.content);
      expect(server.stored.has(body.client_message_id)).toBe(false); // 没有存两次
      server.stored.add(body.client_message_id);
    },
    receipts: async (ids) => ids.filter((id) => server.stored.has(id)),
  };
  const deps: SyncDeps = {
    api,
    sessionUser: () => session.user,
    now: () => clock.now,
    ...options,
  };
  const sync = new SyncEngine(deps);
  /** 和页面一样：退避满了跑一轮，另外每 60 秒检查一次；时间走到 `until`。 */
  const stayOpen = async (until: number) => {
    let check = clock.now + EXPIRY_CHECK_MS;
    for (;;) {
      const next = Math.min(sync.nextRetryAt() ?? Infinity, check);
      if (next > until) break;
      clock.now = next;
      if (next === check) check += EXPIRY_CHECK_MS;
      await sync.run();
    }
    clock.now = until;
  };
  const texts = () => server.sent.map(([text]) => text);
  const times = (text: string) => server.sent.filter(([t]) => t === text).map(([, at]) => at);
  return { server, clock, session, sync, deps, stayOpen, texts, times };
}

const fail = (error: SyncError) => () => {
  throw error;
};

/** 到期的录音，之前“转写失败”过，这次打开里又补传失败了一次（面板上有“重新转写”“改为打字”）。 */
async function failedVoice() {
  const item = await saveRecording(context, new Blob(["a"], { type: "audio/webm" }), 1000, OLD);
  await markTranscribeFailed(item.id, "failed");
  return item;
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  await resetDatabaseForTests();
});
afterEach(resetDatabaseForTests);

describe("到期内容自己再试", () => {
  it("一直 503，开着 2 小时：隔 5 秒、30 秒、2 分钟、之后每 10 分钟，一共 15 次；每分钟的检查不提前试", async () => {
    const { server, stayOpen, sync, times } = setup();
    await saveText(context, "旧", OLD);
    server.onSubmit = fail(BUSY);
    await sync.run();
    await stayOpen(NOW + 2 * HOUR_MS);
    const later = Array.from({ length: 12 }, (_, n) => 155 + 600 * n);
    expect(times("旧")).toEqual([0, 5, 35, ...later]);
    const [item] = await listItems(ALICE);
    expect(item).toMatchObject({ expiry: "waiting", attempts: 0 });
    expect(await listDeleted(ALICE, NOW)).toEqual([]);

    server.onSubmit = () => {};
    await stayOpen(NOW + 2 * HOUR_MS + 610_000);
    expect(await listItems(ALICE)).toEqual([]);
    expect(server.stored.size).toBe(1);
  });

  it("等待从失败的那一刻算起，不从开始传算起", async () => {
    const { server, clock, sync } = setup();
    await saveText(context, "旧", OLD);
    server.onSubmit = () => {
      clock.now += 15_000;
      throw NO_ANSWER;
    };
    await sync.run();
    expect(sync.nextRetryAt()).toBe(NOW + 15_000 + 5_000);
  });

  it("到期以前失败过很多次：到期后马上补传，再失败从 5 秒算起", async () => {
    const { server, clock, sync, stayOpen, times } = setup();
    await saveText(context, "快到期", NOW - 7 * DAY_MS + 60_000);
    server.onSubmit = fail(BUSY);
    await sync.run();
    await stayOpen(NOW + 60_000);
    clock.now = NOW + 61_000;
    await sync.run();
    expect(times("快到期").slice(-1)).toEqual([60]);
    expect(sync.nextRetryAt()).toBe(NOW + 65_000);
  });

  it("三条先后失败：下一次一起试，只读一次 /me", async () => {
    const { server, clock, sync, texts } = setup();
    for (const n of [1, 2, 3]) await saveText(context, `旧 ${n}`, OLD + n);
    server.onSubmit = () => {
      clock.now += 100;
      throw BUSY;
    };
    await sync.run();
    server.meCalls = 0;
    clock.now = sync.nextRetryAt()!;
    await sync.run();
    expect(server.meCalls).toBe(1);
    expect(texts()).toEqual(["旧 1", "旧 2", "旧 3", "旧 1", "旧 2", "旧 3"]);
  });

  it("第一条每次都挂很久：一轮里每条只试一次，后面的都轮得到，新内容仍在前", async () => {
    const { server, clock, sync, texts } = setup();
    for (const n of [1, 2, 3]) await saveText(context, `旧 ${n}`, OLD + n);
    await saveText(context, "新", NOW - 1000);
    server.onSubmit = (text) => {
      if (text === "新") return;
      clock.now += 15_000; // 比 5 秒的退避长：第一条的等待在这一轮里就满了
      throw NO_ANSWER;
    };
    await sync.run();
    expect(texts()).toEqual(["新", "旧 1", "旧 2", "旧 3"]);
  });

  it("后台满 10 分钟回来：马上试，再失败从 5 秒算起", async () => {
    const { server, clock, sync, times } = setup();
    await saveText(context, "旧", OLD);
    server.onSubmit = fail(BUSY);
    await sync.run();
    clock.now += 5_000;
    await sync.run();
    sync.onHidden();
    clock.now += 600_000;
    sync.onVisible();
    await sync.run();
    expect(times("旧")).toEqual([0, 5, 605]);
    expect(sync.nextRetryAt()).toBe(clock.now + 5_000);
  });

  it("404 之后分不清是展会还是客户被删：标“等待上传”，不算上传失败 N 次", async () => {
    const lead: CaptureContext = {
      ...context,
      target: { kind: "lead", leadId: "l", conversationId: "c", leadName: "Lena Vogt" },
    };
    const { server, deps, sync } = setup();
    const item = await saveText(lead, "旧", OLD);
    server.onSubmit = fail({ status: 404 });
    deps.api.notesConversation = fail(NO_ANSWER);
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({ expiry: "waiting", attempts: 0 });
    expect(sync.nextRetryAt()).toBe(NOW + 5_000);
  });

  it("两个标签页：同一时刻只有一个在传，各记各的等待，最后只有一条", async () => {
    let busy = false;
    const lock: SyncDeps["lock"] = async (work) => {
      if (busy) return false;
      busy = true;
      await work().finally(() => (busy = false));
      return true;
    };
    const { server, clock, deps, sync, times } = setup({ lock });
    const other = new SyncEngine(deps);
    await saveText(context, "旧", OLD);
    server.onSubmit = fail(BUSY);
    await Promise.all([sync.run(), other.run()]);
    expect(times("旧")).toEqual([0]);
    await other.run();
    expect(times("旧")).toEqual([0, 0]);
    server.onSubmit = () => {};
    clock.now += 5_000;
    await Promise.all([sync.run(), other.run()]);
    await other.run();
    expect(server.stored.size).toBe(1);
    expect(times("旧")).toEqual([0, 0, 5]);
  });
});

describe("没真的试成的不算失败", () => {
  it.each([
    ["429", { status: 429, retryAfter: 1 }],
    ["登录读不到", { status: 0, code: "SESSION_UNREACHABLE" }],
    ["换了账号", { status: 401, code: "ACCOUNT_CHANGED" }],
    ["401", { status: 401 }],
  ] as [string, SyncError][])("%s：次数不变，下一次失败仍按原来的那一级等", async (_, error) => {
    const { server, clock, sync, times } = setup();
    await saveText(context, "旧", OLD);
    server.onSubmit = fail(BUSY);
    await sync.run();
    clock.now += 5_000;
    server.onSubmit = fail(error);
    await sync.run();
    clock.now += 1_000;
    server.onSubmit = fail(BUSY);
    await sync.run();
    expect(times("旧")).toEqual([0, 5, 6]);
    expect(sync.nextRetryAt()).toBe(clock.now + 30_000); // 第 2 次失败
  });

  it("传的途中被叫停：次数不变", async () => {
    const { server, clock, sync } = setup();
    const item = await failedVoice();
    server.onTranscribe = fail(BUSY);
    await sync.run();
    clock.now += 5_000;
    server.onTranscribe = () => {
      void sync.stop();
      return "转写文字";
    };
    await sync.run();
    expect((await getItem(item.id))?.expiry).toBe("waiting");
    sync.resume();
    server.onTranscribe = fail(BUSY);
    await sync.run();
    expect(sync.nextRetryAt()).toBe(clock.now + 30_000);
  });
});

describe("恢复联网", () => {
  it("请求挂着时恢复联网，之后才失败：这一轮结束马上补一轮；连来 3 次也只补一轮", async () => {
    const { server, clock, sync, texts } = setup();
    await saveText(context, "旧", OLD);
    await saveText(context, "新", NOW - 1000);
    server.onSubmit = fail(NO_ANSWER);
    await sync.run();
    clock.now += 5_000;
    server.sent = [];
    server.meCalls = 0;
    server.onSubmit = (text) => {
      if (text === "新") for (let n = 0; n < 3; n += 1) void sync.run({ online: true });
      clock.now += 15_000;
      if (server.sent.length <= 2) throw NO_ANSWER;
    };
    await sync.run();
    expect(texts()).toEqual(["新", "旧", "新", "旧"]);
    expect(server.meCalls).toBe(2);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("马上试；又失败就等下一级，不回到 5 秒（到期的和没到期的一样）", async () => {
    for (const savedAt of [OLD, NOW]) {
      const { server, clock, sync, texts } = setup();
      const item = await saveText(context, "x", savedAt);
      server.onSubmit = fail(BUSY);
      await sync.run();
      clock.now += 1_000;
      await sync.run();
      expect(texts()).toHaveLength(1);
      await sync.run({ online: true });
      expect(texts()).toHaveLength(2);
      expect(sync.nextRetryAt()).toBe(clock.now + 30_000);
      server.onSubmit = () => {};
      await sync.run({ manual: true });
      expect(await getItem(item.id)).toBeNull();
    }
  });

  it("429 的等待不提前结束：一个请求都不发；“立即同步”才结束它", async () => {
    const { server, clock, sync } = setup();
    await saveText(context, "旧", OLD);
    server.onSubmit = () => {
      void sync.run({ online: true }); // 途中来的也一样
      throw { status: 429, retryAfter: 40 };
    };
    await sync.run();
    clock.now += 1_000;
    await sync.run({ online: true });
    expect(server.meCalls).toBe(1);
    expect(server.sent).toHaveLength(1);
    expect(sync.nextRetryAt()).toBe(NOW + 40_000);
    server.onSubmit = () => {};
    await sync.run({ manual: true });
    expect(await listItems(ALICE)).toEqual([]);
  });
});

describe("一轮途中要求“现在就试”", () => {
  /** 一条到期录音已经试过（失败），另一条还在传时执行 `act`；返回录音在这一轮结束后有没有马上再试。 */
  async function during(act: (sync: SyncEngine, item: LocalItem) => Promise<unknown>) {
    const world = setup();
    const item = await failedVoice();
    await saveText(context, "另一条", OLD + 1000);
    world.server.onTranscribe = fail(BUSY);
    let acted = false;
    world.server.onSubmit = async (text) => {
      if (text !== "另一条" || acted) return;
      acted = true;
      world.server.onTranscribe = () => "转写文字";
      await act(world.sync, item);
    };
    await world.sync.run();
    expect(acted).toBe(true);
    expect(await getItem(item.id)).toBeNull();
    return world;
  }

  it("立即同步", async () => {
    const { texts } = await during(async (sync) => void sync.run({ manual: true }));
    expect(texts()).toEqual(["另一条", "转写文字"]);
  });

  it("重新转写", async () => {
    const { texts } = await during(async (sync, { id }) => {
      await retryTranscription(id);
      void sync.run({ item: id });
    });
    expect(texts()).toEqual(["另一条", "转写文字"]);
  });

  it("改为打字", async () => {
    const { server, texts } = await during(async (sync, item) => {
      await replaceWithText(item.id, context, "打的字", NOW);
      void sync.run();
    });
    expect(texts()).toEqual(["另一条", "打的字"]);
    expect(server.transcribed).toBe(1);
  });

  it("只有点的那一条马上试，别的到期内容照旧等", async () => {
    const { server, clock, sync, texts } = setup();
    const item = await failedVoice();
    await saveText(context, "别的", OLD + 1000);
    server.onTranscribe = fail(BUSY);
    server.onSubmit = fail(BUSY);
    await sync.run();
    server.sent = [];
    server.onTranscribe = () => "转写文字";
    server.onSubmit = () => {};
    clock.now += 1_000;
    await retryTranscription(item.id);
    await sync.run({ item: item.id });
    expect(texts()).toEqual(["转写文字"]);
  });

  it.each([
    ["转写成功", () => "转写文字"],
    ["转写被明确拒绝", fail({ status: 422, code: "TRANSCRIPTION_INVALID_TEXT" })],
  ])(
    "正在转写的就是这一条时改为打字（%s）：打的字不被盖掉或删掉，传的是打的字",
    async (_, answer) => {
      const { server, sync, texts } = setup();
      const item = await failedVoice();
      server.onTranscribe = async () => {
        await replaceWithText(item.id, context, "打的字", NOW);
        void sync.run();
        return answer();
      };
      await sync.run();
      expect(texts()).toEqual(["打的字"]);
      expect(await listItems(ALICE)).toEqual([]);
      expect(await listDeleted(ALICE, NOW)).toEqual([]);
    },
  );

  it.each([{ online: true }, { manual: true }] as RunOptions[])(
    "途中叫停或换了账号：%j 不补跑",
    async (options) => {
      for (const end of ["stop", "session", "account"]) {
        let account = ALICE;
        const { server, session, sync, texts } = setup({ currentAccount: async () => account });
        const item = await saveText(context, "旧", OLD);
        server.onSubmit = () => {
          void sync.run(options);
          if (end === "stop") {
            void sync.stop();
            sync.resume();
          } else if (end === "session") session.user = account = "bob";
          else account = "bob";
          throw NO_ANSWER;
        };
        await sync.run();
        expect([end, texts()]).toEqual([end, ["旧"]]);
        session.user = account = ALICE;
        server.onSubmit = () => {};
        await sync.run({ manual: true });
        expect(await getItem(item.id)).toBeNull();
      }
    },
  );
});

describe("打字页开着时，要代替的录音自己又试了一次（架构师 PR #91 第一轮）", () => {
  /** 补传失败过一次、用户点开“改为打字”的到期录音。 */
  async function typing() {
    const world = setup();
    const item = await failedVoice();
    world.server.onTranscribe = fail(BUSY);
    await world.sync.run();
    world.clock.now += 5_000;
    const save = async () => {
      const now = world.clock.now;
      const typed = await replaceWithText(item.id, context, "打的字", now);
      // 期限从存下的这一刻重新算（PO 2027-01-01）。
      expect(typed).toMatchObject({
        captureKind: "text",
        firstSavedAt: new Date(now).toISOString(),
      });
      expect(typed.id).not.toBe(item.id);
      void world.sync.run(); // 页面存下以后会这样叫一次
    };
    return { ...world, item, save };
  }

  it("A. 已经传完、从手机移除了：打的字照样存下、传上去", async () => {
    const { server, sync, item, save, texts } = await typing();
    server.onTranscribe = () => "转写文字";
    await sync.run();
    expect(await getItem(item.id)).toBeNull();
    await save();
    await sync.idle();
    expect(texts()).toEqual(["转写文字", "打的字"]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("B. 被明确拒绝、已经删除了：打的字照样存下、传上去", async () => {
    const { server, clock, sync, item, save, texts } = await typing();
    server.onTranscribe = fail({ status: 422, code: "TRANSCRIPTION_INVALID_TEXT" });
    await sync.run();
    expect(await getItem(item.id)).toBeNull();
    expect(await listDeleted(ALICE, clock.now)).toHaveLength(1);
    await save();
    await sync.idle();
    expect(texts()).toEqual(["打的字"]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("C. 正在提交转写文字时存下：两条都传上去", async () => {
    const { server, sync, save, texts } = await typing();
    server.onTranscribe = () => "转写文字";
    server.onSubmit = async (text) => {
      if (text === "转写文字") await save();
    };
    await sync.run();
    expect(texts()).toEqual(["转写文字", "打的字"]);
    expect(await listItems(ALICE)).toEqual([]);
  });

  it("D. 提交没有结果、回执也没查到时存下，后来查到已经入库：打的字不跟着删掉", async () => {
    const { server, deps, sync, item, save, texts } = await typing();
    const receipts = deps.api.receipts;
    server.onTranscribe = () => "转写文字";
    server.onSubmit = (text) => {
      if (text !== "转写文字") return;
      server.stored.add(item.id); // 服务器存下了，回答丢了
      throw NO_ANSWER;
    };
    deps.api.receipts = fail(NO_ANSWER);
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({ maybeSent: true });
    deps.api.receipts = receipts;
    await save();
    await sync.idle();
    expect(texts()).toEqual(["转写文字", "打的字"]);
    expect(await listItems(ALICE)).toEqual([]);
  });
});

describe("改为打字以后，那条录音原来的情况不连累打的字", () => {
  /** 存了 `days` 天的录音改为打字，再同步；返回手机上剩下的。 */
  async function typedFrom(
    days: number,
    epoch = "e1",
    prepare?: (world: ReturnType<typeof setup>) => void,
  ) {
    const world = setup();
    const old = await saveRecording(context, new Blob(["a"]), 1000, NOW - days * DAY_MS);
    await markTranscribeFailed(old.id, "failed");
    prepare?.(world);
    await replaceWithText(old.id, { ...context, membershipEpoch: epoch }, "打的字", NOW);
    await world.sync.runExpiry();
    await world.sync.run();
    return { ...world, left: await listAllItems() };
  }
  const readded = ({ deps, server }: ReturnType<typeof setup>) => {
    deps.api.me = async (userId) => {
      server.meCalls += 1;
      return { userId, epoch: "e2", teamId: "team-a" };
    };
  };
  /** 再过 6 天也还在。 */
  const staysSixDays = async ({ clock, sync }: ReturnType<typeof setup>) => {
    clock.now += 6 * DAY_MS;
    await sync.runExpiry();
    await sync.run();
    expect(await listAllItems()).toHaveLength(1);
  };

  it("展会已经删除：标“无法上传”，留在手机上", async () => {
    const world = await typedFrom(8, "e1", ({ deps }) => {
      deps.api.notesConversation = fail({ status: 404 });
    });
    expect(world.left).toMatchObject([
      { text: "打的字", state: "rejected", rejectReason: "exhibition_deleted" },
    ]);
    await staysSixDays(world);
  });

  it("移出又加入，页面还是旧的 epoch：标“无法上传”，留在手机上", async () => {
    const world = await typedFrom(8, "e1", readded);
    expect(world.left).toMatchObject([{ text: "打的字", blocked: { rejoined: true } }]);
    expect(world.texts()).toEqual([]);
    await staysSixDays(world);
  });

  it("移出又加入，页面已经是新的 epoch：照常传上去", async () => {
    const { left, texts } = await typedFrom(8, "e2", readded);
    expect(left).toEqual([]);
    expect(texts()).toEqual(["打的字"]);
  });

  it("录音已满 30 天：打的字照常传上去，不进已删除清单", async () => {
    const { left, texts } = await typedFrom(30);
    expect(left).toEqual([]);
    expect(texts()).toEqual(["打的字"]);
    expect(await listDeleted(ALICE, NOW)).toEqual([]);
  });

  it("这时登录的是别的账号：不发、不删，留给原来的账号", async () => {
    const world = await typedFrom(8, "e1", ({ session }) => {
      session.user = "bob";
    });
    expect(world.left).toMatchObject([{ text: "打的字", ownerUserId: ALICE }]);
    expect(await listItems("bob")).toEqual([]);
    expect(world.server.meCalls).toBe(0);
    await staysSixDays(world);
  });

  it("试过的到期录音改为打字：不算到期，第一次传也不开补传横幅", async () => {
    const { server, sync } = setup();
    const old = await failedVoice();
    server.onTranscribe = fail(BUSY);
    await sync.run();
    await replaceWithText(old.id, context, "打的字", NOW);
    const seen: boolean[] = [];
    server.onSubmit = () => {
      seen.push(sync.catchingUp);
      throw BUSY;
    };
    await sync.run();
    expect(seen).toEqual([false]);
    expect(await listItems(ALICE)).toMatchObject([{ expiry: null, attempts: 1 }]);
  });
});

describe("手机时钟往回跳（QA 2027-01-01）", () => {
  const HOURS = [
    ["1 小时", HOUR_MS],
    ["3 天", 3 * DAY_MS],
    ["40 天", 40 * DAY_MS],
  ] as const;
  const KINDS = [
    ["没到期的", 0, BUSY],
    ["到期的", 20, BUSY],
    ["429 的等待", 0, { status: 429, retryAfter: 600 }],
  ] as [string, number, SyncError][];
  it.each(
    KINDS.flatMap(([kind, days, error]) =>
      HOURS.map(([back, ms]) => ({ kind, back, days, error, ms })),
    ),
  )("$kind，往回跳 $back：下一次每分钟的检查就再试，不反复读 /me", async ({ days, error, ms }) => {
    const { server, clock, sync, stayOpen } = setup();
    await saveText(context, "x", NOW - days * DAY_MS);
    server.onSubmit = fail(error);
    await sync.run();
    clock.now -= ms;
    expect(sync.nextRetryAt()).toBeNull(); // 页面不会拿它去定时
    server.onSubmit = () => {};
    await stayOpen(clock.now + EXPIRY_CHECK_MS);
    expect(await listItems(ALICE)).toEqual([]);
    expect(server.meCalls).toBe(2);
  });
});

describe("补传横幅的开关 `catchingUp`", () => {
  it("第一条还没试过的到期内容开始传时打开，中间插进新内容也开着，这一轮结束关上", async () => {
    const { server, clock, sync } = setup();
    for (const n of [1, 2]) await saveText(context, `旧 ${n}`, OLD + n);
    await saveText(context, "新", NOW - 1000);
    const seen: [string, boolean][] = [];
    server.onSubmit = async (text) => {
      seen.push([text, sync.catchingUp]);
      if (text === "旧 1" && seen.length === 2) await saveText(context, "又一条", NOW);
      if (text.startsWith("旧")) throw BUSY;
    };
    await sync.run();
    expect(seen).toEqual([
      ["新", false],
      ["旧 1", true],
      ["又一条", true],
      ["旧 2", true],
    ]);
    expect(sync.catchingUp).toBe(false);
    // 试过的自己再试、“立即同步”：不打开。
    seen.length = 0;
    clock.now += 5_000;
    await sync.run();
    await sync.run({ manual: true });
    expect(seen.map(([, on]) => on)).toEqual([false, false, false, false]);
  });

  it("429 提前结束：关上", async () => {
    const { server, sync } = setup();
    for (const n of [1, 2]) await saveText(context, `旧 ${n}`, OLD + n);
    server.onSubmit = fail({ status: 429, retryAfter: 40 });
    await sync.run();
    expect(sync.catchingUp).toBe(false);
    expect(server.sent).toHaveLength(1);
  });
});

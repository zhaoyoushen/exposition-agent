/**
 * 真实的 `queueApi` + `apiRequest` + `SyncEngine`，只替换 `fetch` 和登录会话（EA-CLOUD-06，QA EA-QA-46）：
 * 回答不是我们服务器给的（登录页、代理的拒绝页、空的正文）时，手机上的内容不能当作传成功，也不能当作被拒绝。
 */
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMembership } from "../api-client";
import { resetDatabaseForTests } from "./db";
import { queueApi } from "./queue-api";
import {
  getItem,
  listDeleted,
  listItems,
  retryTranscription,
  saveCard,
  saveRecording,
  saveText,
} from "./store";
import { SyncEngine } from "./sync";
import { DAY_MS } from "./time";
import type { CaptureContext, LocalItem } from "./types";

const ALICE = "alice";
const T0 = Date.parse("2026-03-05T15:20:00Z");
const DUE = T0 + 7 * DAY_MS;

vi.mock("../supabase", () => ({
  getSupabase: () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "token", user: { id: "alice" } } },
        error: null,
      }),
    },
  }),
}));

const context: CaptureContext = {
  ownerUserId: ALICE,
  teamId: "team-a",
  teamName: "Nordwind 外贸",
  membershipEpoch: "e1",
  exhibitionId: "fair-1",
  exhibitionTimeZone: "Europe/Berlin",
  target: { kind: "inbox" },
};

type Answer = () => Response;
const json =
  (body: unknown, status = 200): Answer =>
  () =>
    new Response(JSON.stringify(body), { status });
const html =
  (status: number): Answer =>
  () =>
    new Response("<html><body>Sign in to Wi-Fi</body></html>", {
      status,
      headers: { "Content-Type": "text/html" },
    });
const empty =
  (status: number): Answer =>
  () =>
    new Response(null, { status });
/** 我们服务器的错误格式（`presentation/errors.py`）。 */
const refusal = (status: number, code: string, retryable = false): Answer =>
  json({ error: { code, message: "说明", retryable }, request_id: "r1" }, status);

type Step = "me" | "notes" | "transcribe" | "card" | "submit" | "receipts";

/** 替身服务器：平时和真的一样回答；`override` 里的那一步换成别的回答。 */
class Server {
  override: Partial<Record<Step, Answer>> = {};
  /** 返回 true：这个请求一直不回答，只有调用方自己掐断才结束。 */
  hang: (step: Step) => boolean = () => false;
  stored = new Set<string>();
  calls: Step[] = [];
  count = (step: Step) => this.calls.filter((call) => call === step).length;

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = String(input).replace("/api/v1", "");
    const step: Step =
      path === "/me"
        ? "me"
        : path === "/sync/receipts"
          ? "receipts"
          : path.endsWith("/transient-transcription")
            ? "transcribe"
            : path.endsWith("/transient-card-recognition")
              ? "card"
              : path.endsWith("/messages")
                ? "submit"
                : "notes";
    this.calls.push(step);
    if (this.hang(step))
      return new Promise((_, reject) => {
        const signal = init?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason));
      });
    // 会话 id 没读对就会请求 /conversations/undefined/…，真的服务器回 422。
    if (path.includes("undefined")) return refusal(422, "VALIDATION_ERROR")();
    const custom = this.override[step];
    if (custom) return custom();
    if (step === "me")
      return json({ user_id: ALICE, membership_epoch: "e1", team: { id: "team-a" } })();
    if (step === "notes") return json({ id: "notes-1", messages: [] })();
    if (step === "transcribe" || step === "card")
      return json({ status: "succeeded", original_text: "转写文字" })();
    const body = JSON.parse(String(init?.body));
    if (step === "receipts")
      return json({ accepted: body.client_ids.filter((id: string) => this.stored.has(id)) })();
    this.stored.add(body.client_message_id);
    return json({ id: "server-id", client_message_id: body.client_message_id }, 201)();
  };
}

let server: Server;
const engineAt = (clock: { now: number }) =>
  new SyncEngine({ api: queueApi, sessionUser: () => ALICE, now: () => clock.now });
const saveVoice = () => saveRecording(context, new Blob(["abc"], { type: "audio/webm" }), 3000, T0);
const savePhoto = () => saveCard(context, new Blob(["jpg"], { type: "image/jpeg" }), T0);

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  await resetDatabaseForTests();
  resetMembership();
  server = new Server();
  vi.spyOn(globalThis, "fetch").mockImplementation(server.fetch);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetDatabaseForTests();
});

/** 之后网络恢复正常：同一条、同一个编号，最后传上去只有一条，没有进“已删除的内容”。 */
async function recovers(item: LocalItem, clock: { now: number }, sync: SyncEngine) {
  server.override = {};
  await sync.run({ manual: true });
  expect([...server.stored]).toEqual([item.id]);
  expect(await listItems(ALICE)).toEqual([]);
  expect(await listDeleted(ALICE, clock.now)).toEqual([]);
}

describe("只有认得出是这一条的结果才算传成功", () => {
  const NOT_OURS: [string, Answer][] = [
    // 我们自己的网关对不认识的域名也这样回答（QA EA-QA-46）。
    ["200、空的正文", empty(200)],
    ["200、登录页", html(200)],
    ["200、JSON 但没有编号", json({ ok: true })],
    ["201、别的内容的编号", json({ id: "x", client_message_id: "另一条" }, 201)],
    ["201、数组", json([], 201)],
    ["204", empty(204)],
  ];

  it.each(NOT_OURS)("没到期的文字，提交得到 %s：留在手机上，查回执", async (_name, answer) => {
    const item = await saveText(context, "x", T0);
    const clock = { now: T0 };
    const sync = engineAt(clock);
    server.override.submit = answer;
    await sync.run();
    expect(server.count("receipts")).toBe(1);
    expect(await getItem(item.id)).toMatchObject({ state: "saved", attempts: 1, maybeSent: false });
    expect(sync.nextRetryAt()).toBe(T0 + 5_000);
    await recovers(item, clock, sync);
  });

  it.each(NOT_OURS)("到期的录音，提交得到 %s：文字留着，查回执", async (_name, answer) => {
    const item = await saveVoice();
    const clock = { now: DUE };
    const sync = engineAt(clock);
    server.override.submit = answer;
    await sync.run();
    expect(server.count("receipts")).toBe(1);
    expect(await getItem(item.id)).toMatchObject({ text: "转写文字", expiry: "waiting" });
    expect(await listDeleted(ALICE, DUE)).toEqual([]);
    await recovers(item, clock, sync);
    expect(server.count("transcribe")).toBe(1);
  });

  it.each([T0, DUE])(
    "服务器存下了，201 的正文传到一半断了：查回执，只有一条，不重发",
    async (now) => {
      const item = await saveText(context, "x", T0);
      server.override.submit = () => {
        server.stored.add(item.id); // 服务器已经入库
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(`{"id":"x","client_message_id":"${item.id}"`),
            );
            controller.error(new TypeError("network error"));
          },
        });
        return new Response(body, { status: 201 });
      };
      const sync = engineAt({ now });
      await sync.run();
      await sync.run({ manual: true });
      expect(server.count("submit")).toBe(1);
      expect(server.count("receipts")).toBe(1);
      expect([...server.stored]).toEqual([item.id]);
      expect(await listItems(ALICE)).toEqual([]);
      expect(await listDeleted(ALICE, now)).toEqual([]);
    },
  );

  it("服务器其实存下了，只是回答被换掉：查回执查到，按成功，不重发", async () => {
    const item = await saveText(context, "x", T0);
    server.stored.add(item.id);
    server.override.submit = html(200);
    await engineAt({ now: T0 }).run();
    expect(await listItems(ALICE)).toEqual([]);
    expect(server.count("submit")).toBe(1);
  });

  it.each([
    ["空的正文", empty(200)],
    ["登录页", html(200)],
    ["{}", json({})],
    ["accepted 不是列表", json({ accepted: "all" })],
  ])("查回执也得到不认得的回答（%s）：保持“可能已发出”，不当作没入库", async (_name, answer) => {
    const item = await saveText(context, "x", T0);
    const clock = { now: T0 };
    const sync = engineAt(clock);
    server.override = { submit: html(200), receipts: answer };
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({ state: "saved", maybeSent: true });
    await sync.run({ manual: true });
    expect(server.count("submit")).toBe(1);
    expect(await getItem(item.id)).toMatchObject({ state: "saved", maybeSent: true });
    await recovers(item, clock, sync);
  });

  it.each([
    ["登录页", html(200)],
    ["{}", json({})],
  ])("读会话得到 %s：不会拿 undefined 当会话去提交，到期的内容不删", async (_name, answer) => {
    const item = await saveText(context, "x", T0);
    const clock = { now: DUE };
    const sync = engineAt(clock);
    server.override.notes = answer;
    await sync.run();
    expect(server.count("submit")).toBe(0);
    expect(await getItem(item.id)).toMatchObject({ expiry: "waiting" });
    await recovers(item, clock, sync);
  });
});

describe("只有我们服务器的明确拒绝才算拒绝", () => {
  const FOREIGN: [string, Answer][] = [
    ...[400, 403, 404, 405, 407, 421, 425, 451].map((status): [string, Answer] => [
      `${status} 网页`,
      html(status),
    ]),
    ["403 空的正文", empty(403)],
    ["403 别家的 JSON（code 是数字）", json({ error: { code: 403, message: "denied" } }, 403)],
    ["403 别家的 JSON（没有 retryable）", json({ error: { code: "X", message: "m" } }, 403)],
    // 我们服务器自己说可以重试的 4xx：是请我们再试，不是拒绝（PO 2026-12-31）。
    ["409 RETRY（retryable）", refusal(409, "RETRY", true)],
    ["409 TEAM_CHANGED（retryable）", refusal(409, "TEAM_CHANGED", true)],
  ];
  const STEPS: [Step, () => Promise<LocalItem>][] = [
    ["notes", saveVoice],
    ["transcribe", saveVoice],
    ["card", savePhoto],
    ["submit", saveVoice],
  ];
  const CASES = STEPS.flatMap(([step, save]) =>
    FOREIGN.map(([name, answer]) => ({ step, name, save, answer })),
  );

  it.each(CASES)("到期，$step 得到 $name：不删，之后补传", async ({ step, save, answer }) => {
    const item = await save();
    const clock = { now: DUE };
    const sync = engineAt(clock);
    server.override[step] = answer;
    await sync.run();
    await sync.run(); // 本次打开只自动试一次
    expect(server.count(step)).toBe(1);
    expect(await getItem(item.id)).toMatchObject({ state: "saved", expiry: "waiting" });
    expect(await listDeleted(ALICE, DUE)).toEqual([]);
    await recovers(item, clock, sync);
  });

  it.each(CASES)("没到期，$step 得到 $name：按退避自动再试", async ({ step, save, answer }) => {
    const item = await save();
    const clock = { now: T0 };
    const sync = engineAt(clock);
    server.override[step] = answer;
    await sync.run();
    expect(await getItem(item.id)).toMatchObject({
      state: "saved",
      attempts: 1,
      transcribeFailure: null,
      rejectReason: null,
    });
    expect(sync.nextRetryAt()).toBe(T0 + 5_000);
    await recovers(item, clock, sync);
  });

  it("请求前自动读的 /me 得到登录页或拒绝页：说明不了这条内容，到期的也不删", async () => {
    const item = await saveText(context, "x", T0);
    const clock = { now: DUE };
    const sync = engineAt(clock);
    for (const answer of [
      html(200),
      html(403),
      empty(413),
      empty(431),
      refusal(403, "FORBIDDEN"),
    ]) {
      // 引擎自己读的那次放行，之后（读会话之前）自动读的那次换掉。
      let first = true;
      server.override.me = () => {
        if (!first) return answer();
        first = false;
        return json({ user_id: ALICE, membership_epoch: "e1", team: { id: "team-a" } })();
      };
      resetMembership();
      sync.newOpen();
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({ expiry: "waiting" });
      expect(await listDeleted(ALICE, DUE)).toEqual([]);
    }
    await recovers(item, clock, sync);
  });

  it.each([
    ["没到期", T0],
    ["到期", DUE],
  ])(
    "请求前自动读的 /me 一直不回答（%s）：8 秒后这一轮结束，内容留着；恢复后传上去只有一条",
    async (_, now) => {
      const item = await saveText(context, "x", T0);
      const clock = { now };
      const sync = engineAt(clock);
      // 8 秒的计时缩短成 20 毫秒；别的计时不动（fake-indexeddb 也用 setTimeout，不能整个换成假时钟）。
      const real = globalThis.setTimeout;
      const waits: number[] = [];
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        run: () => void,
        ms?: number,
        ...args: []
      ) => {
        if (ms === 8000) waits.push(ms);
        return real(run, ms === 8000 ? 20 : ms, ...args);
      }) as typeof setTimeout);
      // 引擎自己读的那次照常回答，之后自动读的那次不回答。
      server.hang = (step) => step === "me" && server.count("me") > 1;
      await sync.run();
      expect(waits.length).toBeGreaterThan(0);
      expect(server.count("me")).toBe(2);
      expect(server.count("submit")).toBe(0);
      expect(await getItem(item.id)).toMatchObject({ state: "saved", rejectReason: null });
      expect(await listDeleted(ALICE, now)).toEqual([]);

      server.hang = () => false;
      await sync.run({ manual: true }); // “立即同步”
      expect(server.count("submit")).toBe(1);
      expect([...server.stored]).toEqual([item.id]);
      expect(await listItems(ALICE)).toEqual([]);
      expect(await listDeleted(ALICE, now)).toEqual([]);
    },
  );

  it.each([
    ["submit", 422, "VALIDATION_ERROR"],
    ["submit", 403, "FORBIDDEN"],
    ["submit", 409, "CONFLICT"],
    ["transcribe", 422, "INVALID_INPUT"],
    ["transcribe", 413, "AUDIO_TOO_LARGE"],
  ] as [Step, number, string][])(
    "%s 得到我们服务器的 %i %s：照旧是明确拒绝，到期的删除并记清单",
    async (step, status, code) => {
      const item = await saveVoice();
      server.override[step] = refusal(status, code);
      await engineAt({ now: DUE }).run();
      expect(await getItem(item.id)).toBeNull();
      expect((await listDeleted(ALICE, DUE)).map((entry) => entry.reason)).toEqual(["expired"]);
    },
  );

  it.each([
    [409, "MEMBERSHIP_EPOCH_MISMATCH"],
    [403, "TEAM_MEMBERSHIP_REVOKED"],
  ])("成员身份的拒绝（%i %s）：没到期标“无法上传”，到期删除并记清单", async (status, code) => {
    const item = await saveText(context, "x", T0);
    server.override.submit = refusal(status, code);
    await engineAt({ now: T0 }).run();
    expect((await getItem(item.id))?.blocked).not.toBeNull();
    const second = await saveText(context, "y", T0);
    await engineAt({ now: DUE }).run();
    expect(await getItem(second.id)).toBeNull();
    expect((await listDeleted(ALICE, DUE)).map((entry) => entry.reason)).toEqual([
      "unuploadable_expired",
      "unuploadable_expired",
    ]);
  });

  it("名片照片太大（我们服务器的 413）：照旧删除并记清单", async () => {
    await savePhoto();
    server.override.card = refusal(413, "CARD_IMAGE_TOO_LARGE");
    await engineAt({ now: DUE }).run();
    expect(await listItems(ALICE)).toEqual([]);
    expect(await listDeleted(ALICE, DUE)).toHaveLength(1);
  });
});

/**
 * 网关的 413、431 没有我们的格式，也算明确拒绝（PO 2026-12-31，架构师同日书面通过：
 * https://github.com/zhaoyoushen/exposition-agent/pull/81#issuecomment-8259062136）；传之前先核对大小。
 */
describe("太大、永远传不上去的内容：明确拒绝，不反复上传", () => {
  const BINARY: [Step, () => Promise<LocalItem>][] = [
    ["transcribe", saveVoice],
    ["card", savePhoto],
  ];
  const expired = async () => (await listDeleted(ALICE, DUE)).map((entry) => entry.reason);

  it.each(BINARY.flatMap(([step, save]) => [413, 431].map((status) => ({ step, save, status }))))(
    "网关对 $step 回 $status（空的正文）：没到期标失败、不自动再传；到期试一次，删除并记清单",
    async ({ step, save, status }) => {
      const item = await save();
      const clock = { now: T0 };
      const sync = engineAt(clock);
      server.override[step] = empty(status);
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({
        state: "transcribe_failed",
        transcribeFailure: "failed",
      });
      expect(sync.nextRetryAt()).toBeNull();
      clock.now = T0 + DAY_MS;
      await sync.run({ manual: true });
      expect(server.count(step)).toBe(1);

      clock.now = DUE;
      await sync.run();
      expect(server.count(step)).toBe(2);
      expect(await getItem(item.id)).toBeNull();
      expect(await expired()).toEqual(["expired"]);
    },
  );

  it.each([413, 431])(
    "网关对提交回 %i（空的正文）：标“无法上传”，不再试；到期删除并记清单",
    async (status) => {
      const item = await saveText(context, "x", T0);
      const clock = { now: T0 };
      const sync = engineAt(clock);
      server.override.submit = empty(status);
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({ state: "rejected", rejectReason: "server" });
      await sync.run({ manual: true });
      clock.now = DUE;
      await sync.run();
      expect(server.count("submit")).toBe(1);
      expect(await expired()).toEqual(["unuploadable_expired"]);
    },
  );

  const bytes = (size: number, type: string) => new Blob([new Uint8Array(size)], { type });
  const MB = 1024 * 1024;
  const big = {
    voice: (size: number) => saveRecording(context, bytes(size, "audio/webm"), 3000, T0),
    card: (size: number) => saveCard(context, bytes(size, "image/jpeg"), T0),
  };

  it.each([
    ["voice", "transcribe", 10 * MB],
    ["card", "card", 5 * MB],
  ] as const)(
    "%s 超过服务器的上限：一次都不上传，标失败；点了重试也不传；到期删除并记清单",
    async (kind, step, limit) => {
      const item = await big[kind](limit + 1);
      const clock = { now: T0 };
      const sync = engineAt(clock);
      await sync.run();
      expect(await getItem(item.id)).toMatchObject({
        state: "transcribe_failed",
        transcribeFailure: "failed",
      });
      expect(sync.nextRetryAt()).toBeNull();
      await retryTranscription(item.id);
      await sync.run({ manual: true });
      expect((await getItem(item.id))?.state).toBe("transcribe_failed");
      clock.now = DUE;
      await sync.run();
      expect(server.count(step)).toBe(0);
      expect(await getItem(item.id)).toBeNull();
      expect(await expired()).toEqual(["expired"]);
    },
  );

  it.each([
    ["voice", 10 * MB],
    ["card", 5 * MB],
  ] as const)("%s 正好等于上限：照常上传", async (kind, limit) => {
    const item = await big[kind](limit);
    await engineAt({ now: T0 }).run();
    expect([...server.stored]).toEqual([item.id]);
    expect(await listItems(ALICE)).toEqual([]);
  });
});

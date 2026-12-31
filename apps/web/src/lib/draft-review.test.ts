import { describe, expect, it, vi } from "vitest";
import { onCountsChanged } from "./counts-changed";
import { ApiError } from "./api-client";
import {
  FIELD_LIMIT,
  type ReviewApi,
  changedFields,
  changedFieldsText,
  charCount,
  conflictTime,
  decidedPanelText,
  draftConflict,
  editedByMe,
  editedPanelBody,
  overLimitFields,
  overLimitMessage,
  partitionFields,
  promptDecided,
  recheckReview,
  showDateCorrectedHint,
  submitReview,
  supersededBracket,
  unsavedSummary,
} from "./draft-review";
import type { Draft, Lead, LeadFields } from "./lead-fields";
import { leadFields } from "./lead-fields";
import { createSubmission } from "./submission";

vi.mock("./supabase", () => ({ getSupabase: () => ({}) }));

function blank(values: Partial<LeadFields> = {}): LeadFields {
  return { ...(Object.fromEntries(leadFields.map(([f]) => [f, null])) as LeadFields), ...values };
}

const draft: Draft = {
  id: "d1",
  revision: 1,
  base_version: 0,
  candidate_data: blank({ company: "Hemma AB" }),
};

function lead(values: Partial<Lead> = {}): Lead {
  return {
    id: "l1",
    exhibition_id: "e1",
    exhibition_name: "虚构展",
    conversation_id: "c1",
    version: 0,
    confirmed_data: null,
    draft,
    messages: [],
    older_messages_before: null,
    processing: {
      state: "idle",
      count: 0,
      run_id: null,
      error_code: null,
      failure_kind: null,
      has_pending_draft: true,
    },
    ...values,
  };
}

function ids() {
  let n = 0;
  return () => `id-${++n}`;
}

function submissions() {
  return { save: createSubmission(ids()), confirm: createSubmission(() => `c-${Math.random()}`) };
}

describe("字数（与服务器同一规则）", () => {
  it("按码点计，先去首尾空白；emoji 算 1", () => {
    expect(charCount("  你好 \n")).toBe(2);
    expect(charCount("😀a")).toBe(2);
    expect(charCount(null)).toBe(0);
  });

  it("超限字段按页面顺序，备注超限时不写后半句", () => {
    const fields = blank({
      notes: "x".repeat(FIELD_LIMIT + 3),
      company: "y".repeat(FIELD_LIMIT + 1),
    });
    expect(overLimitFields(fields)).toEqual([
      { field: "company", excess: 1 },
      { field: "notes", excess: 3 },
    ]);
    expect(overLimitMessage("notes", 3)).toBe("这一项超出上限 3 字。请删掉重复内容。");
    expect(overLimitMessage("company", 1)).toBe(
      "这一项超出上限 1 字。请删掉重复内容，或把细节放到“备注”。",
    );
    expect(overLimitFields(blank({ notes: ` ${"x".repeat(FIELD_LIMIT)} ` }))).toEqual([]);
  });
});

describe("分组、没提到的、你改过", () => {
  it("空字段收进“没提到的”；跟进日期只有原话时不收起", () => {
    const loaded = blank({ company: "Hemma", follow_up_date_raw: "下周二" });
    const { groups, empty } = partitionFields(loaded);
    expect(groups.map((g) => g.title)).toEqual(["客户是谁", "下一步"]);
    expect(groups[1].fields).toEqual(["follow_up_date"]);
    expect(empty).toContain("moq");
    expect(empty).not.toContain("follow_up_date");
    expect(partitionFields(blank()).empty).toContain("follow_up_date");
  });

  it("“你改过”和 AI 原值比较，忽略首尾空白；手工草稿不标", () => {
    const ai = blank({ company: "Hemma", quantity: "500" });
    const now = blank({ company: " Hemma ", quantity: "800" });
    expect([...editedByMe(now, ai)]).toEqual(["quantity"]);
    expect(editedByMe(now, null).size).toBe(0);
  });

  it("改了哪几项：两项用“和”，三项以上写前两项和总数", () => {
    const before = blank();
    const after = blank({ quantity: "1", follow_up_date: "2026-03-17" });
    expect(changedFields(before, after)).toEqual(["quantity", "follow_up_date"]);
    expect(changedFieldsText(["quantity", "follow_up_date"])).toBe("改了“数量”和“跟进日期”");
    expect(changedFieldsText(["quantity", "follow_up_date", "moq", "notes", "city"])).toBe(
      "改了“数量”“跟进日期”等 5 项",
    );
    expect(unsavedSummary(before, { ...after, notes: "x".repeat(FIELD_LIMIT + 1) })).toEqual({
      changed: 3,
      overLimit: 1,
    });
  });

  it("D8：包含被校正的记录且跟进日期有值才提示", () => {
    const withIds = { ...draft, included_message_ids: ["m1"] };
    const messages = [{ id: "m1", captured_at_corrected: true }];
    expect(showDateCorrectedHint(withIds, messages, blank({ follow_up_date: "2026-03-17" }))).toBe(
      true,
    );
    expect(showDateCorrectedHint(withIds, messages, blank())).toBe(false);
    expect(
      showDateCorrectedHint(
        withIds,
        [{ id: "m2", captured_at_corrected: true }],
        blank({ follow_up_date: "x" }),
      ),
    ).toBe(false);
  });
});

describe("冲突文案", () => {
  const edited = new ApiError("x", 409, undefined, "DRAFT_STATE_CHANGED", {
    reason: "DRAFT_EDITED",
    by_name: "陈一",
    at: "2026-03-12T09:32:00Z",
    by_me: false,
  });

  it("读出原因和谁、何时；不是草稿冲突时为 null", () => {
    expect(draftConflict(edited)).toEqual({
      reason: "DRAFT_EDITED",
      byName: "陈一",
      at: "2026-03-12T09:32:00Z",
      byMe: false,
    });
    expect(draftConflict(new ApiError("x", 409, undefined, "SPLIT_UNDECIDED"))).toBeNull();
    expect(draftConflict(new ApiError("x", 500))).toBeNull();
  });

  it("时间按展会时区：当天只写时分，不是当天加月日", () => {
    const now = new Date("2026-03-12T15:00:00Z");
    expect(conflictTime("2026-03-12T09:32:00Z", "Europe/Paris", now)).toBe("10:32");
    expect(conflictTime("2026-03-11T09:32:00Z", "Europe/Paris", now)).toBe("03-11 10:32");
  });

  it("DRAFT_EDITED 正文；DRAFT_SUPERSEDED 本人引起时没有括号", () => {
    const now = new Date("2026-03-12T15:00:00Z");
    const conflict = draftConflict(edited)!;
    expect(editedPanelBody(conflict, ["quantity", "follow_up_date"], "Europe/Paris", now)).toBe(
      "陈一 在 10:32 改了“数量”和“跟进日期”。你的修改存不进去了，要在最新的资料上重新改。",
    );
    const superseded = {
      reason: "DRAFT_SUPERSEDED" as const,
      byName: "王小雨",
      at: conflict.at,
      byMe: false,
    };
    expect(supersededBracket(superseded, "Europe/Paris", now)).toBe("（王小雨，10:32）");
    expect(supersededBracket({ ...superseded, byMe: true }, "Europe/Paris", now)).toBe("");
    expect(supersededBracket({ ...superseded, byName: null }, "Europe/Paris", now)).toBe("");
  });
});

function api(overrides: Partial<ReviewApi> = {}): ReviewApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    save: vi.fn(async (_id, body) => {
      calls.push(`save:${body.request_id}:${body.revision}`);
      return { ...draft, revision: body.revision + 1 };
    }),
    confirm: vi.fn(async (_id, body) => {
      calls.push(`confirm:${body.revision}`);
      return lead({ version: 1, confirmed_data: draft.candidate_data });
    }),
    readLead: vi.fn(async () => lead()),
    query: vi.fn(async () => ({ accepted: [] })),
    ...overrides,
  } as ReviewApi & { calls: string[] };
}

describe("两步确认", () => {
  it("没改过只发确认；改过先存再用新 revision 确认", async () => {
    const clean = api();
    expect(
      (
        await submitReview({
          mode: "confirm",
          draft,
          fields: draft.candidate_data,
          dirty: false,
          api: clean,
          submissions: submissions(),
        })
      ).kind,
    ).toBe("confirmed");
    expect(clean.calls).toEqual(["confirm:1"]);

    const dirty = api();
    await submitReview({
      mode: "confirm",
      draft,
      fields: draft.candidate_data,
      dirty: true,
      api: dirty,
      submissions: submissions(),
    });
    expect(dirty.calls).toEqual(["save:id-1:1", "confirm:2"]);
  });

  it("第一步成功、第二步明确没处理：停在“已存草稿、未确认”", async () => {
    const client = api({
      confirm: vi.fn(async () => {
        throw new ApiError("连接不上", 0);
      }),
    });
    const outcome = await submitReview({
      mode: "confirm",
      draft,
      fields: draft.candidate_data,
      dirty: true,
      api: client,
      submissions: submissions(),
    });
    expect(outcome).toMatchObject({ kind: "not_done", step: "confirm", saved: { revision: 2 } });
  });

  it("确认没处理、但客户已被别人确认：走版本冲突面板", async () => {
    const client = api({
      confirm: vi.fn(async () => {
        throw new ApiError("超时", 0);
      }),
      readLead: vi.fn(async () =>
        lead({
          version: 1,
          confirmed_data: draft.candidate_data,
          confirmed_by_name: "陈一",
          confirmed_at: "2026-03-12T09:32:00Z",
        }),
      ),
    });
    const outcome = await submitReview({
      mode: "confirm",
      draft,
      fields: draft.candidate_data,
      dirty: false,
      api: client,
      submissions: submissions(),
    });
    expect(outcome).toEqual({
      kind: "conflict",
      conflict: {
        reason: "LEAD_CONFIRMED",
        byName: "陈一",
        at: "2026-03-12T09:32:00Z",
        byMe: false,
      },
    });
  });

  it("存草稿结果不明确、查询确认已处理：重新读取拿到新 revision", async () => {
    const client = api({
      save: vi.fn(async () => {
        throw new ApiError("服务器出错", 502);
      }),
      query: vi.fn(async (ids: string[]) => ({ accepted: ids })),
      readLead: vi.fn(async () => lead({ draft: { ...draft, revision: 2 } })),
    });
    const outcome = await submitReview({
      mode: "save",
      draft,
      fields: draft.candidate_data,
      dirty: true,
      api: client,
      submissions: submissions(),
    });
    expect(outcome).toEqual({ kind: "saved", draft: { ...draft, revision: 2 } });
  });

  it("第一个请求没有明确结果时才通知“正在确认”，明确成功时不通知", async () => {
    const steps: string[] = [];
    const unclear = api({
      save: vi.fn(async () => {
        throw new ApiError("连接不上", 0);
      }),
    });
    await submitReview({
      mode: "save",
      draft,
      fields: draft.candidate_data,
      dirty: true,
      api: unclear,
      submissions: submissions(),
      onChecking: (step) => steps.push(step),
    });
    expect(steps).toEqual(["save"]);
    steps.length = 0;
    await submitReview({
      mode: "confirm",
      draft,
      fields: draft.candidate_data,
      dirty: true,
      api: api(),
      submissions: submissions(),
      onChecking: (step) => steps.push(step),
    });
    expect(steps).toEqual([]);
  });

  it("确认成功（包括查回执才知道的）通知重新读取首页数字；存草稿不通知（EA-FIX-01）", async () => {
    const heard = vi.fn();
    const stop = onCountsChanged(heard);
    const common = { draft, fields: draft.candidate_data, dirty: false };
    await submitReview({ ...common, mode: "save", api: api({}), submissions: submissions() });
    expect(heard).not.toHaveBeenCalled();
    await submitReview({ ...common, mode: "confirm", api: api({}), submissions: submissions() });
    expect(heard.mock.calls).toEqual([["now"]]);
    const unclear = api({
      confirm: vi.fn(async () => {
        throw new ApiError("连接不上", 0);
      }),
      query: vi.fn(async (ids: string[]) => ({ accepted: ids })),
    });
    await submitReview({ ...common, mode: "confirm", api: unclear, submissions: submissions() });
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
  });

  it("结果不依赖之后的重新读取：已确认不读取；没处理、存成功时读取失败只标 readFailed", async () => {
    const readFails = vi.fn(async () => {
      throw new ApiError("连接不上", 0);
    });
    // 确认没有回应、查询说“已处理”：直接按确认成功，不读取。
    const done = api({
      confirm: vi.fn(async () => {
        throw new ApiError("连接不上", 0);
      }),
      query: vi.fn(async (ids: string[]) => ({ accepted: ids })),
      readLead: readFails,
    });
    expect(
      await submitReview({
        mode: "confirm",
        draft,
        fields: draft.candidate_data,
        dirty: false,
        api: done,
        submissions: submissions(),
      }),
    ).toEqual({ kind: "confirmed" });
    expect(readFails).not.toHaveBeenCalled();
    // 查询说“没处理”、读取失败：仍是“没确认成功”，另标 readFailed。
    const notDone = api({
      confirm: vi.fn(async () => {
        throw new ApiError("连接不上", 0);
      }),
      readLead: readFails,
    });
    expect(
      await submitReview({
        mode: "confirm",
        draft,
        fields: draft.candidate_data,
        dirty: false,
        api: notDone,
        submissions: submissions(),
      }),
    ).toEqual({ kind: "not_done", step: "confirm", saved: undefined, readFailed: true });
    // 存草稿查询确认“已处理”、读取失败：算存成功，没有新的 revision。
    const saved = api({
      save: vi.fn(async () => {
        throw new ApiError("服务器出错", 502);
      }),
      query: vi.fn(async (ids: string[]) => ({ accepted: ids })),
      readLead: readFails,
    });
    expect(
      await submitReview({
        mode: "save",
        draft,
        fields: draft.candidate_data,
        dirty: true,
        api: saved,
        submissions: submissions(),
      }),
    ).toEqual({ kind: "saved", readFailed: true });
  });

  it("查询也失败 → unknown；“重新确认”只查询、复用同一个编号", async () => {
    const subs = submissions();
    let queried: string[] = [];
    const client = api({
      save: vi.fn(async () => {
        throw new ApiError("连接不上", 0);
      }),
      query: vi.fn(async (ids: string[]) => {
        queried = ids;
        throw new ApiError("连接不上", 0);
      }),
    });
    const outcome = await submitReview({
      mode: "save",
      draft,
      fields: draft.candidate_data,
      dirty: true,
      api: client,
      submissions: subs,
    });
    expect(outcome).toEqual({ kind: "unknown", step: "save", reason: "no_response" });
    const first = queried;
    client.query = vi.fn(async (ids: string[]) => {
      queried = ids;
      return { accepted: [] };
    });
    expect(await recheckReview({ step: "save", draft, api: client, submissions: subs })).toEqual({
      kind: "not_done",
      step: "save",
    });
    expect(queried).toEqual(first);
    expect(client.save).toHaveBeenCalledTimes(1);
  });

  it("409 分到冲突、多位客户把关和其他拒绝", async () => {
    const reject = (error: ApiError) =>
      api({
        confirm: vi.fn(async () => {
          throw error;
        }),
      });
    const run = (client: ReviewApi) =>
      submitReview({
        mode: "confirm",
        draft,
        fields: draft.candidate_data,
        dirty: false,
        api: client,
        submissions: submissions(),
      });
    expect((await run(reject(new ApiError("x", 409, undefined, "SPLIT_UNDECIDED")))).kind).toBe(
      "split_undecided",
    );
    expect(
      (
        await run(
          reject(
            new ApiError("x", 409, undefined, "DRAFT_STATE_CHANGED", { reason: "RECORD_DELETED" }),
          ),
        )
      ).kind,
    ).toBe("conflict");
    expect((await run(reject(new ApiError("x", 422)))).kind).toBe("rejected");
  });

  it("改过再确认、存成功后确认被拒绝：结果带上存好的那一份（打开 v2 前必须修好的第 1 条）", async () => {
    const edited = blank({ company: "Hemma AB", city: "Malmö" });
    const run = (error: ApiError) =>
      submitReview({
        mode: "confirm",
        draft,
        fields: edited,
        dirty: true,
        api: api({
          confirm: vi.fn(async () => {
            throw error;
          }),
        }),
        submissions: submissions(),
      });
    for (const [error, kind] of [
      [new ApiError("x", 409, undefined, "SPLIT_UNDECIDED"), "split_undecided"],
      [new ApiError("x", 422, undefined, "VALIDATION_ERROR"), "rejected"],
      [
        new ApiError("x", 409, undefined, "DRAFT_STATE_CHANGED", { reason: "LEAD_CONFIRMED" }),
        "conflict",
      ],
    ] as const) {
      const outcome = await run(error);
      expect(outcome.kind).toBe(kind);
      expect("saved" in outcome && outcome.saved?.revision).toBe(2);
    }
    // 没改过（只发确认）：没有存好的那一份。
    const clean = await submitReview({
      mode: "confirm",
      draft,
      fields: draft.candidate_data,
      dirty: false,
      api: api({
        confirm: vi.fn(async () => {
          throw new ApiError("x", 409, undefined, "SPLIT_UNDECIDED");
        }),
      }),
      submissions: submissions(),
    });
    expect(clean).toEqual({ kind: "split_undecided", saved: undefined });
  });
});

describe("别人已经处理过这条提示（EA-12 v2 第 5 条）", () => {
  const now = new Date("2026-03-12T12:00:00Z");
  const tz = "Europe/Berlin";
  const split = {
    decision: "split" as const,
    byName: "陈一",
    at: "2026-03-12T09:32:00Z",
    byMe: false,
  };

  it("第一句按知道什么来选，接着按按了哪个按钮，最后按有没有没保存的修改", () => {
    expect(decidedPanelText(split, "split", 2, false, tz, now)).toEqual({
      title: "这条记录已经被拆分了",
      body: "陈一 在 10:32 把它拆成了 2 条，放进了自己的待处理。你不用再拆。",
    });
    expect(decidedPanelText(split, "split", 2, true, tz, now).body).toBe(
      "陈一 在 10:32 把它拆成了 2 条，放进了自己的待处理。你不用再拆。这一页上没保存的修改不会保留。",
    );
    expect(decidedPanelText(split, "not_multiple", 3, false, tz, now).body).toBe(
      "陈一 在 10:32 把它拆成了 3 条，放进了自己的待处理。",
    );
    expect(decidedPanelText(split, "not_multiple", 3, true, tz, now).body).toBe(
      "陈一 在 10:32 把它拆成了 3 条，放进了自己的待处理。这一页上没保存的修改不会保留。",
    );
    const unknown = { ...split, byName: null, at: null };
    expect(decidedPanelText(unknown, "split", 2, false, tz, now).body).toBe(
      "别人已经把它拆成了 2 条，放进了自己的待处理。你不用再拆。",
    );
    // 不是当天：写“03-11 10:32”。
    const yesterday = { ...split, at: "2026-03-11T09:32:00Z" };
    expect(decidedPanelText(yesterday, "split", 2, false, tz, now).body).toMatch(
      /^陈一 在 03-11 10:32 /,
    );
  });

  it("别人选了“只有 1 位客户”：另一种标题；有没保存的修改时同样加最后一句", () => {
    const other = { ...split, decision: "not_multiple" as const };
    expect(decidedPanelText(other, "split", 2, false, tz, now)).toEqual({
      title: "这条提示已经处理过了",
      body: "陈一 在 10:32 选了“只有 1 位客户”，这条记录没有拆分。",
    });
    expect(decidedPanelText(other, "not_multiple", 2, true, tz, now).body).toBe(
      "陈一 在 10:32 选了“只有 1 位客户”，这条记录没有拆分。这一页上没保存的修改不会保留。",
    );
    expect(decidedPanelText({ ...other, byName: null }, "split", 2, false, tz, now).body).toBe(
      "别人已经选了“只有 1 位客户”，这条记录没有拆分。",
    );
  });

  it("只认 SPLIT_PROMPT_DECIDED", () => {
    const error = new ApiError("x", 409, undefined, "SPLIT_PROMPT_DECIDED", {
      decision: "not_multiple",
      by_name: "陈一",
      at: "2026-03-12T09:32:00Z",
      by_me: true,
    });
    expect(promptDecided(error)).toEqual({
      decision: "not_multiple",
      byName: "陈一",
      at: "2026-03-12T09:32:00Z",
      byMe: true,
    });
    expect(promptDecided(new ApiError("x", 404, undefined, "NOT_FOUND"))).toBeNull();
    expect(promptDecided(new Error("x"))).toBeNull();
  });
});

/**
 * 界面写法的规则（states.md §1.1“删除时间写在哪里”、§1.2、§1“打字 · 超长”、§8；Designer Q6）。
 */
import { describe, expect, it } from "vitest";
import { catchUpCount, chooseHomeBanner } from "@/components/record/home-banner";
import { groupDeleted } from "@/components/device/deleted-page";
import { lostText } from "@/components/device/deletion-notice";
import { cardState } from "@/components/record/card-capture";
import { cardPhotoSize } from "../card-photo";
import { groupRecords, type PendingRecord } from "../pending-api";
import {
  cardPhotoLine,
  dataUseNotice,
  NOTICE_VERSION,
  type DataFlow,
} from "@/content/data-use-notice";
import { checkRecordText, overLimitMessage, RECORD_TEXT_MAX, textLength } from "../text-limit";
import { itemTitle, rejectReasonText, syncRow, UNUPLOADABLE_LABEL } from "./labels";
import { recordingWriteMode } from "./recording-mode";
import { DAY_MS } from "./time";
import type { DeletedEntry, LocalItem } from "./types";

const T0 = Date.parse("2026-03-05T15:20:00Z");
const ZONE = "Europe/Berlin";

function item(values: Partial<LocalItem> = {}): LocalItem {
  return {
    id: "i1",
    ownerUserId: "alice",
    teamId: "team-a",
    teamName: "Nordwind 外贸",
    membershipEpoch: "e1",
    exhibitionId: "fair",
    exhibitionTimeZone: ZONE,
    target: { kind: "inbox" },
    captureKind: "voice",
    captureGroupId: null,
    firstSavedAt: new Date(T0).toISOString(),
    text: null,
    durationMs: 42_000,
    mime: "audio/webm",
    chunkCount: 1,
    state: "saved",
    transcribeFailure: null,
    blocked: null,
    rejectReason: null,
    maybeSent: false,
    attempts: 0,
    lastFailure: null,
    expiry: null,
    ...values,
  };
}

const ctx = (now: number, extra: Partial<{ online: boolean; inFlight: string | null }> = {}) => ({
  now,
  online: true,
  inFlight: null,
  ...extra,
});

describe("同步面板每一行", () => {
  it("第 1–4 天：标签写上传状态，小字写首次保存和删除时间", () => {
    const row = syncRow(item(), ctx(T0 + 60_000, { online: false }), ZONE);
    expect(row.chip).toMatchObject({ tone: "local", text: "等待网络" });
    expect(row.detail).toBe("首次保存 今天 16:20 · 3月12日 16:20 删除");
  });

  it("第 5 天起：标签黄色写删除时间，小字写上传状态", () => {
    const row = syncRow(item({ attempts: 3 }), ctx(T0 + 4 * DAY_MS + 1), ZONE);
    expect(row.chip).toMatchObject({ tone: "due", text: "3月12日 16:20 删除" });
    expect(row.detail).toContain("上传失败 3 次");
  });

  it("最后 24 小时：红色“今天 / 明天”；时区不同加“（手机时间）”", () => {
    const now = T0 + 6.5 * DAY_MS;
    expect(syncRow(item(), ctx(now), ZONE).chip).toMatchObject({
      tone: "fail",
      text: "今天 16:20 删除",
    });
    expect(syncRow(item(), ctx(now), "Asia/Shanghai").chip.text).toBe(
      "今天 23:20 删除（手机时间）",
    );
  });

  it("到期正在补传 / 已到期等待上传（最晚 30 天删除）", () => {
    const now = T0 + 7 * DAY_MS + 1;
    const uploading = syncRow(item({ expiry: "waiting" }), ctx(now, { inFlight: "i1" }), ZONE);
    expect(uploading.chip).toEqual({ tone: "fail", text: "已到期，正在上传", spinner: true });
    const waiting = syncRow(item({ expiry: "waiting" }), ctx(now), ZONE);
    expect(waiting.chip).toMatchObject({ tone: "due", text: "已到期，等待上传" });
    expect(waiting.detail).toBe("首次保存 03-05 16:20 · 最晚 4月4日 17:20 删除");
    expect(uploading.detail).toBe(waiting.detail); // 自动再试时行高不变（EA-M1A-03，Designer 2-C）
    // 满 30 天前最后 24 小时，标签换成“正在上传”，删除时间仍写在小字里。
    const last = syncRow(item(), ctx(T0 + 29.5 * DAY_MS, { inFlight: "i1" }), ZONE);
    expect(last.chip.text).toBe("已到期，正在上传");
    expect(last.detail).toMatch(/^首次保存 03-05 16:20 · 最晚 (今天|明天) 17:20 删除$/);
  });

  it("无法上传：被移除成员的和被明确拒绝的用同一个标签；拒绝原因按 Designer Q6", () => {
    const blocked = item({ blocked: { reason: "epoch_mismatch", rejoined: false } });
    expect(syncRow(blocked, ctx(T0), ZONE).chip.text).toBe(UNUPLOADABLE_LABEL);
    const rejected = item({ state: "rejected", rejectReason: "lead_deleted" });
    expect(syncRow(rejected, ctx(T0), ZONE).chip).toMatchObject({ tone: "fail", text: "无法上传" });
    expect(rejectReasonText(rejected)).toBe("这位客户已经被删除。");
    expect(rejectReasonText(item({ state: "rejected", rejectReason: "exhibition_deleted" }))).toBe(
      "这个展会已经被删除。",
    );
    expect(rejectReasonText(item({ state: "rejected", rejectReason: "server" }))).toBe(
      "服务器没有接受这条内容。",
    );
  });

  it("标题：补充一条带存下时的客户名称，新记的写“未命名客户”", () => {
    expect(itemTitle(item())).toBe("未命名客户 · 录音");
    const lead = item({
      captureKind: "text",
      target: { kind: "lead", leadId: "l", conversationId: "c", leadName: "Lena Vogt" },
    });
    expect(itemTitle(lead)).toBe("Lena Vogt · 文字");
  });
});

describe("首页横幅（同一屏只一条）", () => {
  const now = T0 + 6.5 * DAY_MS;
  it("删除前 24 小时 > 无法上传 > 存储快满 > 第 5 天起的提醒", () => {
    const warning = item({ id: "w" });
    const blocked = item({ id: "b", blocked: { reason: "revoked", rejoined: false } });
    const reminder = item({ id: "r", firstSavedAt: new Date(T0 + 2 * DAY_MS).toISOString() });
    expect(chooseHomeBanner([warning, blocked, reminder], now, 0, true, false)?.kind).toBe(
      "warning",
    );
    expect(chooseHomeBanner([blocked, reminder], now, 0, true, false)?.kind).toBe("blocked");
    expect(chooseHomeBanner([reminder], now, 0, true, false)?.kind).toBe("storage_low");
    expect(chooseHomeBanner([reminder], now, 0, false, false)?.kind).toBe("reminder");
    expect(chooseHomeBanner([reminder], now, 0, false, true)).toBeNull(); // 当天提醒过
  });

  it("补传期间换成“已到期，正在试着上传”；被移除成员的内容不触发 24 小时警告", () => {
    const expired = item({ id: "x" });
    expect(chooseHomeBanner([expired], T0 + 7 * DAY_MS, 1, false, false)?.kind).toBe(
      "expired_uploading",
    );
    const blocked = item({ blocked: { reason: "revoked", rejoined: false } });
    expect(chooseHomeBanner([blocked], now, 0, false, false)?.kind).toBe("blocked");
  });
});

describe("补传横幅的 N（EA-M1A-03，Designer 2027-01-01）", () => {
  const now = T0 + 7 * DAY_MS + 1;
  const sync = { catchingUp: true, inFlight: "a", online: true };
  const due = item({ id: "a" });
  it("算到期、还没试过的，包括正在传的；试过的、无法上传的、没到期的、查不到回执的不算", () => {
    const items = [
      due,
      item({ id: "b" }),
      item({ id: "waiting", expiry: "waiting" }),
      item({ id: "rejected", state: "rejected" }),
      item({ id: "blocked", blocked: { reason: "revoked", rejoined: false } }),
      item({ id: "fresh", firstSavedAt: new Date(now).toISOString() }),
      item({ id: "sent", maybeSent: true }),
    ];
    expect(catchUpCount(items, now, sync)).toBe(2);
    expect(catchUpCount(items, now, { ...sync, inFlight: "fresh" })).toBe(2); // 中间插进新内容
    expect(catchUpCount(items, now, { ...sync, inFlight: null })).toBe(2); // 两条之间
    expect(catchUpCount([{ ...due, maybeSent: true }], now, sync)).toBe(1); // 正在提交
  });
  it("还没轮到到期的、断网：不显示；试过的再试时，别的横幅原样留着", () => {
    expect(catchUpCount([due], now, { ...sync, catchingUp: false })).toBe(0);
    expect(catchUpCount([due], now, { ...sync, online: false })).toBe(0);
    const tried = item({ id: "a", expiry: "waiting" });
    const last = item({ id: "w", firstSavedAt: new Date(T0 + DAY_MS / 2).toISOString() });
    const count = catchUpCount([tried, last], now, sync);
    expect(chooseHomeBanner([tried, last], now, count, false, false)).toMatchObject({
      kind: "warning",
      items: [{ id: "w" }],
    });
  });
});

describe("打字上限（12000 个码点，不去首尾空白）", () => {
  it("emoji 按码点计；首尾空白也算；全是空白不能存", () => {
    expect(textLength("😀a")).toBe(2);
    expect(checkRecordText(" ".repeat(10) + "x")).toEqual({ ok: true, length: 11 });
    expect(checkRecordText("😀".repeat(RECORD_TEXT_MAX)).ok).toBe(true);
    expect(checkRecordText("😀".repeat(RECORD_TEXT_MAX) + " ")).toMatchObject({
      ok: false,
      reason: "too_long",
      over: 1,
    });
    expect(checkRecordText(" \n ")).toMatchObject({ ok: false, reason: "empty" });
    expect(overLimitMessage(3)).toBe("超出上限 3 字，请删减。");
  });
});

describe("数据去向说明（按配置选写法，说明键）", () => {
  const local: DataFlow = {
    transcription: { recipient: "own_server", name: "", outside_mainland_china: false },
    extraction: {
      recipient: "third_party",
      name: "OpenRouter",
      outside_mainland_china: true,
    },
  };
  it("第 1 段本机转写，第 2 段境外服务商；名字从配置来，中英之间加空格", () => {
    const notice = dataUseNotice(local);
    expect(notice.paragraphs[0]).toBe(
      "录音上传到本应用的服务器转成文字，转好就删除。手机和服务器上都不保留录音。",
    );
    expect(notice.paragraphs[1]).toMatch(
      /^文字会发给 OpenRouter 的 AI 模型，整理成客户资料。这家服务商在中国大陆以外/,
    );
    expect(notice.usage).toBe("请只录你自己总结的客户要点，不要录下和客户的对话。");
  });

  it("本机模型不接第二句；兜底写法不写服务商", () => {
    const ollama = dataUseNotice({
      ...local,
      extraction: { recipient: "own_server", name: "", outside_mainland_china: false },
    });
    expect(ollama.paragraphs[1]).toBe(
      "文字由本应用服务器上的 AI 模型整理成客户资料，不发给别的公司。",
    );
    const fallback = dataUseNotice(null);
    expect(fallback.paragraphs[0]).toContain("可能在本应用的服务器上处理，也可能发给第三方");
    expect(fallback.key).toBe(`v${NOTICE_VERSION}|1:fallback|2:fallback`);
  });

  it("写邮件的一段（EA-10）：按服务商写，本机模型不说发给别的公司；说明键不变，不会让人重看", () => {
    const notice = dataUseNotice(local);
    expect(notice.paragraphs[2]).toBe(
      "写邮件草稿时，这位客户已确认资料里用来写邮件的几项会发给 OpenRouter 的 AI 模型；" +
        "客户的联系方式和备注不发。你的姓名、签名和公司英文名也不发，由本应用填进落款。" +
        "邮件由你自己发出，系统不代发。",
    );
    expect(notice.paragraphs.at(-1)).toContain("以后可以在");
    expect(notice.key).toBe("v1|1:own_server|2:outside:OpenRouter");
    expect(notice.title).toBe("记下的内容会去哪里");
    expect(dataUseNotice(null).paragraphs[2]).toContain("会发给文字整理的服务商；客户的");
    const own = { recipient: "own_server", name: "", outside_mainland_china: false } as const;
    const ollama = dataUseNotice({ ...local, extraction: own });
    expect(ollama.paragraphs[2]).toBe(
      "写邮件草稿时，这位客户已确认资料里用来写邮件的几项由本应用服务器上的 AI 模型处理，不发给别的公司；" +
        "客户的联系方式和备注不交给模型。你的姓名、签名和公司英文名也不交给模型，由本应用填进落款。" +
        "邮件由你自己发出，系统不代发。",
    );
    expect(ollama.emailNote).toBe("");
    const unnamed = { recipient: "third_party", name: "", outside_mainland_china: false } as const;
    const anonymous = dataUseNotice({ ...local, extraction: unnamed });
    expect(anonymous.paragraphs[2]).toBe(dataUseNotice(null).paragraphs[2]);
    expect(anonymous.emailNote).toBe("这些资料会发给文字整理的服务商来写草稿。");
    const abroad = { ...unnamed, outside_mainland_china: true };
    expect(dataUseNotice({ ...local, extraction: abroad }).emailNote).toBe(
      "这些资料会发给文字整理的服务商来写草稿。这家服务商在中国大陆以外，内容会传到境外。",
    );
    expect(notice.emailNote).toBe(
      "这些资料会发给 OpenRouter 来写草稿。这家服务商在中国大陆以外，内容会传到境外。",
    );
    expect(dataUseNotice(null).emailNote).toBe("这些资料会发给文字整理的服务商来写草稿。");
  });

  it("说明键：服务商变了才变，措辞不影响；兜底和实际配置不同", () => {
    const a = dataUseNotice(local).key;
    const b = dataUseNotice({
      ...local,
      extraction: { ...local.extraction, name: "Another Vendor" },
    }).key;
    expect(a).not.toBe(b);
    expect(a).not.toBe(dataUseNotice(null).key);
    expect(dataUseNotice(local).key).toBe(a);
  });
});

describe("名片（EA-09）", () => {
  const stub = { recipient: "own_server", name: "", outside_mainland_china: false } as const;
  const bailian = {
    recipient: "third_party",
    name: "阿里云百炼",
    outside_mainland_china: false,
  } as const;
  const abroad = { recipient: "third_party", name: "Acme", outside_mainland_china: true } as const;
  const base: DataFlow = { transcription: stub, extraction: stub };

  it("面板里的一行跟着 data_flow 走：换服务商、在境外都会变", () => {
    expect(cardPhotoLine(stub)).toBe("照片上传到本应用的服务器认出上面的文字，服务器不保留照片。");
    expect(cardPhotoLine({ ...bailian, name: "" })).toBe(
      "照片会发给识别服务商认出上面的文字，服务器不保留照片。",
    );
    expect(cardPhotoLine(bailian)).toBe("照片会发给阿里云百炼认出上面的文字，服务器不保留照片。");
    expect(cardPhotoLine(abroad)).toBe(
      "照片会发给 Acme 认出上面的文字，服务器不保留照片。这家服务商在中国大陆以外，照片会传到境外。",
    );
  });

  it("数据去向说明：只在能识别名片时多出名片段，并进说明键；没配置时键和原来一样", () => {
    const plain = dataUseNotice(base);
    const withCard = dataUseNotice({ ...base, card: bailian });
    expect(dataUseNotice({ ...base, card: null })).toEqual(plain);
    expect(plain.paragraphs.join()).not.toContain("名片");
    expect(withCard.paragraphs[2]).toBe(
      "名片照片会发给阿里云百炼，认出上面的文字。阿里云百炼那边怎么处理，按它自己的条款。服务器不保存照片；文字存到手机后，应用里的这张照片就删除。手机相册里原来的照片不受影响。",
    );
    expect(dataUseNotice({ ...base, card: abroad }).paragraphs[2]).toBe(
      "名片照片会发给 Acme，认出上面的文字。这家服务商在中国大陆以外，照片会传到境外。Acme 那边怎么处理，按它自己的条款。服务器不保存照片；文字存到手机后，应用里的这张照片就删除。手机相册里原来的照片不受影响。",
    );
    expect(dataUseNotice({ ...base, card: { ...bailian, name: "" } }).paragraphs[2]).toContain(
      "名片照片会发给识别服务商，认出上面的文字。识别服务商那边怎么处理",
    );
    expect(dataUseNotice({ ...base, card: stub }).paragraphs[2]).toBe(
      "名片照片上传到本应用的服务器，认出上面的文字，认好就删除，不发给别的公司。服务器上不保留照片；文字存到手机后，应用里的这张照片也删除。手机相册里原来的照片不受影响。",
    );
    expect(plain.key).toBe(`v${NOTICE_VERSION}|1:own_server|2:own_server`);
    const keys = [
      plain.key,
      withCard.key,
      dataUseNotice({ ...base, card: { ...bailian, name: "Acme" } }).key,
      dataUseNotice({ ...base, card: abroad }).key, // 同名、在境外：也算变了
      dataUseNotice({ ...base, card: stub }).key,
    ];
    expect(new Set(keys).size).toBe(5);
  });

  it("给不出服务商名字但在境外：面板小字和说明都照样写会传到境外", () => {
    const unnamed = { ...abroad, name: "" };
    expect(cardPhotoLine(unnamed)).toBe(
      "照片会发给识别服务商认出上面的文字，服务器不保留照片。这家服务商在中国大陆以外，照片会传到境外。",
    );
    expect(dataUseNotice({ ...base, card: unnamed }).paragraphs[2]).toContain(
      "名片照片会发给识别服务商，认出上面的文字。这家服务商在中国大陆以外，照片会传到境外。识别服务商那边怎么处理，按它自己的条款。",
    );
  });

  it("标签：名片写“识别失败”，没认出文字和录音一样", () => {
    const failed = { captureKind: "card", state: "transcribe_failed" } as const;
    const chip = (values: Partial<LocalItem>) => syncRow(item(values), ctx(T0), ZONE).chip.text;
    expect(chip({ ...failed, transcribeFailure: "failed" })).toBe("识别失败");
    expect(chip({ ...failed, transcribeFailure: "not_configured" })).toBe("识别失败");
    expect(chip({ ...failed, transcribeFailure: "no_speech" })).toBe("没认出文字");
    const working = ctx(T0, { inFlight: "i1" });
    expect(syncRow(item({ captureKind: "card" }), working, ZONE).chip.text).toBe("识别中");
    expect(syncRow(item({ captureKind: "card", text: "x" }), working, ZONE).chip.text).toBe(
      "上传中",
    );
  });

  it("06-02 的状态：等待、自动再试、已识别、失败", () => {
    const card = item({ captureKind: "card" });
    expect(cardState(card)).toBe("waiting");
    expect(cardState({ ...card, attempts: 1 })).toBe("retrying");
    expect(cardState({ ...card, attempts: 1, text: "Lena" })).toBe("recognized");
    expect(cardState(null)).toBe("recognized");
    // 429：等一会儿再试，不算失败；已经识别出文字、已经明确失败的不受影响。
    expect(cardState(card, true)).toBe("retrying");
    expect(cardState({ ...card, text: "Lena" }, true)).toBe("recognized");
    expect(cardState({ ...card, state: "transcribe_failed" }, true)).toBe("failed");
    expect(cardState({ ...card, state: "transcribe_failed", transcribeFailure: "no_speech" })).toBe(
      "no_speech",
    );
  });

  it("缩放：长边最多 2048，不放大", () => {
    expect(cardPhotoSize(4096, 3072)).toEqual({ width: 2048, height: 1536 });
    expect(cardPhotoSize(1000, 4000)).toEqual({ width: 512, height: 2048 });
    expect(cardPhotoSize(800, 600)).toEqual({ width: 800, height: 600 });
  });

  it("照片读不出：标题按丢的种类写；已删除页里和录音分成两组", () => {
    const lost = (captureKind: "voice" | "card", itemId: string): DeletedEntry => ({
      itemId,
      ownerUserId: "alice",
      leadName: null,
      capturedAt: new Date(T0).toISOString(),
      exhibitionTimeZone: ZONE,
      captureKind,
      deletedAt: new Date(T0).toISOString(),
      reason: "storage_lost",
      notified: false,
    });
    const voice = lost("voice", "a");
    const card = lost("card", "b");
    expect(lostText([voice]).title).toBe("1 条录音读不出来了");
    expect(lostText([card]).title).toBe("1 张名片照片读不出来了");
    expect(lostText([voice, card]).title).toBe("2 条内容读不出来了");
    expect(groupDeleted([voice, card]).map((group) => group.title.split(" · ")[1])).toEqual([
      "录音读不出",
      "名片照片读不出",
    ]);
  });

  it("待处理：同组的录音和名片算一项，录音在前；没有组编号的各自一项", () => {
    const record = (id: string, kind: "voice" | "card", group?: string) =>
      ({ id, capture_kind: kind, capture_group_id: group ?? null }) as PendingRecord;
    const groups = groupRecords([
      record("card", "card", "g"),
      record("alone", "voice"),
      record("voice", "voice", "g"),
    ]);
    expect(groups.map((group) => group.map((row) => row.id))).toEqual([
      ["voice", "card"],
      ["alone"],
    ]);
  });
});

describe("录音写入方式按引擎选（架构师 Q3）", () => {
  it("支持 webm 的（Chromium）每秒一块；只有 mp4 的（WebKit）停止时写", () => {
    expect(recordingWriteMode((mime) => mime.startsWith("audio/webm"))).toBe("chunked");
    expect(recordingWriteMode((mime) => mime === "audio/mp4")).toBe("on_stop");
  });
});

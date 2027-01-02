"use client";

/**
 * 记录首页的那一条横幅（states.md 通用规则“同屏多条系统提示”、§1.1、§8）：同一屏只显示一条，优先级
 * 删除前 24 小时的警告（补传期间换成“已到期，正在试着上传”）> 无法上传 > 存储快满 > 第 5 天起的提醒 >
 * 离线（离线只由胶囊和大按钮副文案表达，不出横幅）。写入失败是阻断面板（08-05），不在这里。
 */
import { earliestDelete } from "@/lib/local-queue/labels";
import {
  deleteAt,
  deleteTimeLabel,
  hardLimitAt,
  isUnuploadable,
  phoneTimeZone,
  stageOf,
} from "@/lib/local-queue/time";
import type { LocalItem } from "@/lib/local-queue/types";
import { blockedBody } from "../device/sync-panel";
import { Banner, BannerAction } from "../ui/banner";
import { KeepTogether } from "../ui/keep-together";

export type HomeBanner =
  | { kind: "expired_uploading"; count: number }
  | { kind: "warning"; items: LocalItem[] }
  | { kind: "blocked"; items: LocalItem[] }
  | { kind: "storage_low" }
  | { kind: "reminder"; items: LocalItem[] }
  | null;

/**
 * 首页横幅“N 条内容已到期，正在试着上传”的 N：这一轮里到期、还没试过的，包括正在传的那一条；0 是不显示。
 * 第一条还没试过的开始传时出现，到它们都试过才收起——中间插进新内容、两条之间的空当都不收，录音按钮只动两次
 * （Designer 2026-12-31、2027-01-01）。试过没传上的（`expiry === "waiting"`）以后再试不算，所以自动再试、
 * “立即同步”都不出这条横幅。断网就收起，不等进行中的请求失败。
 */
export function catchUpCount(
  items: LocalItem[],
  now: number,
  sync: { catchingUp: boolean; inFlight: string | null; online: boolean },
): number {
  if (!sync.catchingUp || !sync.online) return 0;
  return items.filter(
    (item) =>
      now >= deleteAt(item) &&
      now < hardLimitAt(item) &&
      !isUnuploadable(item) &&
      item.state !== "recording" &&
      item.expiry !== "waiting" &&
      // “可能已发出”、还没查到回执的，这一轮轮不到；正在提交的那一条也带这个标记，要算。
      (!item.maybeSent || item.id === sync.inFlight),
  ).length;
}

/** 选出首页要显示的那一条（纯函数，便于测试）。`catchUp` 见 `catchUpCount`。 */
export function chooseHomeBanner(
  items: LocalItem[],
  now: number,
  catchUp: number,
  storageLow: boolean,
  reminderShownToday: boolean,
): HomeBanner {
  if (catchUp > 0) return { kind: "expired_uploading", count: catchUp };
  const uploadable = items.filter((item) => !isUnuploadable(item));
  const warning = uploadable.filter((item) => stageOf(item, now) === "warning");
  if (warning.length) return { kind: "warning", items: warning };
  const blocked = items.filter((item) => item.blocked);
  if (blocked.length) return { kind: "blocked", items: blocked };
  if (storageLow) return { kind: "storage_low" };
  const reminder = uploadable.filter((item) => stageOf(item, now) === "reminder");
  if (reminder.length && !reminderShownToday) return { kind: "reminder", items: reminder };
  return null;
}

function when(items: LocalItem[], now: number): string {
  const at = earliestDelete(items, now) ?? now;
  return deleteTimeLabel(at, now, items[0].exhibitionTimeZone, phoneTimeZone());
}

export function HomeBannerView({
  banner,
  now,
  online,
  onSync,
}: {
  banner: HomeBanner;
  now: number;
  online: boolean;
  onSync: () => void;
}) {
  if (!banner) return null;
  const action = <BannerAction onClick={onSync}>立即同步</BannerAction>;
  if (banner.kind === "expired_uploading")
    return (
      <Banner tone="alert" role="status" title={`${banner.count} 条内容已到期，正在试着上传`}>
        没传上的先留着，稍后再试；服务器明确不收的会被删除。
      </Banner>
    );
  if (banner.kind === "warning") {
    const label = when(banner.items, now);
    const thirty = banner.items.some((item) => now >= deleteAt(item));
    const age = thirty ? "存了快 30 天，还没上传。" : "存了快 7 天，还没上传。";
    const reason = online ? age : "现在没有网络，请尽快连上。";
    if (banner.items.length === 1)
      return (
        <Banner tone="alert" title={<KeepTogether text={`1 条内容${label}`} />} action={action}>
          {reason}
        </Banner>
      );
    const earliest = label.replace(/ 删除/, "");
    return (
      <Banner tone="alert" title={`${banner.items.length} 条内容 24 小时内删除`} action={action}>
        <KeepTogether text={`最早的${earliest}。${reason}`} />
      </Banner>
    );
  }
  if (banner.kind === "blocked")
    return (
      <Banner tone="alert" title={`有 ${banner.items.length} 条内容无法上传`}>
        <KeepTogether text={blockedBody(banner.items, now)} />
      </Banner>
    );
  if (banner.kind === "storage_low")
    return (
      <Banner tone="warn" title="手机存储空间快满了" action={action}>
        请尽快同步或清理空间。
      </Banner>
    );
  const label = when(banner.items, now);
  return (
    <Banner tone="warn" title={`${banner.items.length} 条内容还没上传`} action={action}>
      <KeepTogether text={`最早的一条 ${label}。`} />
      {online ? "点“立即同步”现在上传。" : "现在没有网络，请尽快连上。"}
    </Banner>
  );
}

/** “存储快满”的临时阈值（PO Q8，EA-04 真机后再定）：剩余不到 100 MB 或已用超过 90%。 */
export const STORAGE_LOW_BYTES = 100 * 1024 * 1024;
export const STORAGE_LOW_RATIO = 0.9;

export async function storageLow(): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.storage?.estimate) return false;
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (!quota || usage === undefined) return false;
    return quota - usage < STORAGE_LOW_BYTES || usage / quota > STORAGE_LOW_RATIO;
  } catch {
    return false;
  }
}

"use client";

import { useDeviceQueue } from "../device/device-queue";
import { useShell } from "./shell-provider";

export type HomeNumbers = { recordedToday: number; needsAction: number; confirmed: number };

/**
 * 页面上显示的三个数字。首页“等你处理”、“全部待处理 N”和底部角标都用这一个 `needsAction`，不各自再加一遍，
 * 所以一定相同（EA-FIX-01）：服务器的数加上这台手机上、当前展会的“需要重试”（转写失败、没认出文字）。
 * null：服务器的数还没读到，三处都不显示数字。
 */
export function useHomeNumbers(): HomeNumbers | null {
  const { counts, current } = useShell();
  const { items } = useDeviceQueue();
  if (!counts) return null;
  const localRetry = items.filter(
    (item) => item.state === "transcribe_failed" && item.exhibitionId === current?.id,
  ).length;
  return {
    recordedToday: counts.recorded_today,
    needsAction: counts.needs_action + localRetry,
    confirmed: counts.confirmed,
  };
}

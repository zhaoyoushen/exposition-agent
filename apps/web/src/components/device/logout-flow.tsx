"use client";

/**
 * 退出登录 / 换一个账号时本机有没上传的内容（EA-08；样稿 16-01 至 16-05；states.md §8.2）。
 *
 * - 没有内容：直接退出，不加确认；
 * - 只有被移除成员的内容（“无法上传”，存下时的 epoch 和现在不同）：16-05，只有一步，“删除这 N 条并退出”；
 * - 其他（包括正在上传、被服务器明确拒绝的）：16-01 / 16-02 选择面板，“去同步，先不退出”（打开同步面板，
 *   不自动退出）或“放弃这 N 条并退出”→ 16-03 二次确认 → 先放弃本机内容、再退出（顺序固定）；
 * - 放弃失败：不退出，留在面板上（16-04），N 用当时剩余的条数；放弃成功、退出失败：“没能退出，请再试一次。”，
 *   主按钮只重试退出；
 * - 主动退出走完放弃后，清掉这个账号的已删除清单和提醒标记（被动退出不走这里，验收 13）。
 *
 * 打开面板时触发一次同步：同步开始前会读 `/me` 比较 epoch（ea08c 第 3 点的比较时机），失败保持原标记。
 */
import { useState } from "react";
import { clearAccountRecords } from "@/lib/local-queue/store";
import type { LocalItem } from "@/lib/local-queue/types";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";
import { useDeviceQueue } from "./device-queue";

export type LogoutVariant = "logout" | "switch";

const TEXT = {
  logout: {
    sync: "去同步，先不退出",
    discard: (n: number) => `放弃这 ${n} 条并退出`,
    confirmTitle: (n: number) => `放弃这 ${n} 条内容并退出？`,
    removedAction: (n: number) => `删除这 ${n} 条并退出`,
  },
  switch: {
    sync: "去同步，先不换账号",
    discard: (n: number) => `放弃这 ${n} 条并换账号`,
    confirmTitle: (n: number) => `放弃这 ${n} 条内容并换账号？`,
    removedAction: (n: number) => `删除这 ${n} 条并换账号`,
  },
} as const;

type Step = "choose" | "confirm" | "removed";

/**
 * 点“退出登录”时调用 `begin()`：没有本机内容时直接调用 `signOut`；否则打开面板。
 * `signOut` 只负责退出这一步，返回错误文字（null = 已退出）。
 */
export function useLogoutFlow(signOut: () => Promise<string | null>) {
  const queue = useDeviceQueue();
  const [open, setOpen] = useState(false);
  const [direct, setDirect] = useState<{ busy: boolean; error: string | null }>({
    busy: false,
    error: null,
  });
  async function begin() {
    if (direct.busy) return; // 退出请求还在路上（最多约 5 秒）：再点不重复发
    const total = queue.counts.pending + queue.counts.rejected + queue.counts.blocked;
    if (total === 0) {
      setDirect({ busy: true, error: null });
      const failure = await signOut();
      setDirect({ busy: false, error: failure });
      return;
    }
    queue.kick();
    setOpen(true);
  }
  return { open, begin, close: () => setOpen(false), direct };
}

export function LogoutSheet({
  open,
  variant,
  onClose,
  signOut,
}: {
  open: boolean;
  variant: LogoutVariant;
  onClose: () => void;
  /** 只做退出这一步；返回错误文字，null 表示已退出。 */
  signOut: () => Promise<string | null>;
}) {
  const queue = useDeviceQueue();
  const text = TEXT[variant];
  const n = queue.counts.pending + queue.counts.rejected;
  const m = queue.counts.blocked;
  // 打开时按数量选面板（调用方只在打开时渲染这个组件）；面板开着时传完的，N 跟着减少，
  // 传到 0 时面板保持打开、不自动退出。
  const [step, setStep] = useState<Step>(() => (n === 0 && m > 0 ? "removed" : "choose"));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [discarded, setDiscarded] = useState(false);

  async function finish(filter: (item: LocalItem) => boolean) {
    setBusy(true);
    setFailure(null);
    if (!discarded) {
      const result = await queue.discard(filter);
      if (!result.ok) {
        setBusy(false);
        setFailure(
          step === "removed"
            ? `没能删除这 ${result.remaining} 条内容，还没有退出。请再试一次。`
            : `没能放弃这 ${result.remaining} 条内容，还没有退出。请再试一次。`,
        );
        return;
      }
      setDiscarded(true);
      if (queue.userId) await clearAccountRecords(queue.userId).catch(() => undefined);
    }
    const signOutFailure = await signOut();
    setBusy(false);
    if (signOutFailure) setFailure("没能退出，请再试一次。");
  }

  const team = queue.items.find((item) => item.blocked)?.teamName ?? "";
  const rejoined = queue.items.find((item) => item.blocked)?.blocked?.rejoined ?? false;
  const offline = !queue.online;

  if (step === "removed") {
    return (
      <Sheet
        open={open}
        onClose={onClose}
        busy={busy}
        title={`退出后，这 ${m} 条内容会被删除`}
        description={
          rejoined
            ? `这 ${m} 条内容是你上次离开“${team}”团队之前存的，无法上传。退出登录后，它们会从这台手机上立即删除，不能恢复。`
            : `你已经不在“${team}”团队里，这 ${m} 条内容无法上传。退出登录后，它们会从这台手机上立即删除，不能恢复。`
        }
      >
        {failure ? <Banner tone="alert" title={failure} className="mb-3" /> : null}
        <div className="grid gap-2">
          <Button
            variant="danger-solid"
            size="lg"
            block
            loading={busy}
            onClick={() => void finish(() => true)}
          >
            {busy ? "正在退出" : failure ? "再试一次" : text.removedAction(m)}
          </Button>
          <Button variant="ghost" block onClick={onClose}>
            先不退出
          </Button>
        </div>
      </Sheet>
    );
  }

  if (step === "confirm") {
    const body =
      m > 0
        ? `这 ${n} 条录音和记录，以及 ${m} 条无法上传的内容，会从这台手机上立即删除，不能恢复。`
        : `这 ${n} 条录音和记录会从这台手机上立即删除，不能恢复。`;
    return (
      <Sheet
        open={open}
        onClose={onClose}
        busy={busy}
        title={text.confirmTitle(n)}
        description={body}
      >
        {failure ? <Banner tone="alert" title={failure} className="mb-3" /> : null}
        <div className="grid gap-2">
          <Button
            variant="danger-solid"
            size="lg"
            block
            loading={busy}
            onClick={() => void finish(() => true)}
          >
            {busy ? "正在退出" : failure ? "再试一次" : text.discard(n)}
          </Button>
          <Button variant="ghost" block disabled={busy} onClick={() => setStep("choose")}>
            先不放弃
          </Button>
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={`这台手机上还有 ${n} 条没上传的内容`}
      description={
        m > 0
          ? `退出登录前要先处理它们。另有 ${m} 条内容无法上传，退出后会从这台手机上删除。`
          : "退出登录前要先处理它们。"
      }
    >
      <div className="grid gap-4">
        <div className="grid gap-1">
          <Button
            size="lg"
            block
            onClick={() => {
              onClose();
              queue.openPanel({ sync: true });
            }}
          >
            {text.sync}
          </Button>
          <p className="m-0 text-meta text-muted">
            {offline ? "现在没有网络，连上后会自动上传。" : "上传完成后再退出，内容不会丢。"}
          </p>
        </div>
        <div className="grid gap-1">
          <Button variant="danger" block onClick={() => setStep("confirm")}>
            {text.discard(n)}
          </Button>
          <p className="m-0 text-meta text-muted">
            这 {n} 条录音和记录会从这台手机上立即删除，不能恢复。
          </p>
        </div>
      </div>
    </Sheet>
  );
}

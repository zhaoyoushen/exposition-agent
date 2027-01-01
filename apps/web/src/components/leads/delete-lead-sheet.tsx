"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { withoutRefresh } from "@/lib/failure-text";
import { startDeleteTapGuard } from "@/lib/delete-tap-guard";
import { ApiError, apiRequest } from "@/lib/api-client";
import { countsChanged } from "@/lib/counts-changed";
import {
  deleteUnclearReason,
  failureCause,
  isRejection,
  type FailureCause,
} from "@/lib/request-failure";
import { FAILURE_TEXT, failureReason, type FailureReason } from "@/lib/team-api";
import { Banner, BannerAction } from "../ui/banner";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";

/** GET /leads/{id}/delete-summary（架构师 2026-12-23）：确认面板打开时读，只是提示，删除时不传回。 */
export type DeleteSummary = {
  record_count: number;
  others_record_count: number;
  /** 别人的人数（名字最多返回 5 个，前端写“等 N 人”）。 */
  other_recorder_count: number;
  other_recorders: string[];
};

type Load =
  | { kind: "loading" }
  | { kind: "ready"; summary: DeleteSummary }
  | { kind: "failed"; reason: FailureReason };
/**
 * done：删除已经成功（或 404 按成功处理），正在离开这一页。主按钮保持“正在删除”、不能再点，
 * 直到页面离开——不回到可点状态，否则这时多按的一下会再发一次 DELETE（EA-19 N2 / #50 C-1）。
 */
type Phase = "idle" | "deleting" | "checking" | "done";
type Failure =
  | { kind: "rejected"; message: string }
  | { kind: "still_there" }
  | { kind: "unknown"; cause: FailureCause };

/** 分配来的随手记那一句（Designer + PO 2026-12-23 定稿）：有记录就显示，不带数字。 */
export const NOTES_SENTENCE =
  "从随手记分配来的记录，原文还留在录入人各自的展会记录里，不会回到“待处理”。";

/** “录入人：王小雨、李强。”名字最多 3 个，超过写“王小雨、李强、陈一等 5 人。”。 */
export function recordersLine(names: string[], count: number): string {
  const shown = names.slice(0, 3).join("、");
  return count > 3 ? `录入人：${shown}等 ${count} 人。` : `录入人：${shown}。`;
}

/**
 * 删除客户的确认面板（EA-20 C17；Designer 2026-12-23 的文案，样子同删除记录的面板，样稿 19-10 至 19-15）。
 *
 * 打开时读删除提示的数字：读取中只有标题和“正在读取…”，主操作不可用；读取失败写原因和“重新读取”，
 * 这时不能删除。读到后：第一句写记录数；有记录时第二句说随手记原文不回“待处理”；有别人录的记录时
 * 黄色提醒列出录入人，主操作写“仍然删除”。失败时红色横幅替换黄色提醒（同一屏只一条横幅）。
 *
 * 删除没有回执：没有回应、超时或 5xx 时重新读取这位客户——不在了（404）按成功处理；还在 →
 * “再删除一次”；读取也失败 → “重新确认”（只重新读取，不再发删除），不显示“先不删除”。
 * 只有用户点了主操作才发 DELETE。
 */
export function DeleteLeadSheet({
  leadId,
  name,
  open,
  onClose,
  onDeleted,
}: {
  leadId: string;
  /** 客户的名字；没有时标题写“删除这位客户？”。 */
  name: string | null;
  open: boolean;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [phase, setPhase] = useState<Phase>("idle");
  // 同步的“正在处理”锁：两下点得很近（20ms）时，第二下读到的 phase 还是旧值，只靠 state
  // 挡不住重复的 DELETE。成功后不释放，直到面板重新打开。
  const working = useRef(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const read = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      const summary = (await apiRequest(`/leads/${leadId}/delete-summary`)) as DeleteSummary;
      setLoad({ kind: "ready", summary });
    } catch (error) {
      setLoad({ kind: "failed", reason: failureReason(error) });
    }
  }, [leadId]);

  // 面板每次打开：清掉上一次的结果，重新读数字（不是每次渲染）。
  const start = useCallback(() => {
    working.current = false;
    setPhase("idle");
    setFailure(null);
    void read();
  }, [read]);
  useEffect(() => {
    // 打开时发起读取：在 effect 里发起首次读取是本项目页面的既有写法（见 team-page.tsx）。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (open) start();
  }, [open, start]);

  /** 删除成功（或按成功处理）：按钮保持忙，离开这一页。 */
  function finish() {
    setPhase("done");
    countsChanged("now");
    onDeleted();
  }

  /**
   * 删除结果不明确：重新读取这位客户。404 = 已经不在了，按成功处理。
   * ``fromConfirm``：由 ``confirm`` 在结果不明确时调用（锁已经拿着）；用户点“重新确认”时自己拿锁。
   */
  async function recheck(fromConfirm = false) {
    if (!fromConfirm) {
      if (working.current) return;
      working.current = true;
    }
    // EA-19 N1：“重新确认”也可能以删除成功结束、回到列表，同样记下用户的点按。
    startDeleteTapGuard();
    setPhase("checking");
    try {
      await apiRequest(`/leads/${leadId}`);
      working.current = false;
      setPhase("idle");
      setFailure({ kind: "still_there" });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        finish();
        return;
      }
      working.current = false;
      setPhase("idle");
      setFailure({ kind: "unknown", cause: failureCause(error) });
    }
  }

  async function confirm() {
    if (load.kind !== "ready" || phase !== "idle" || working.current) return;
    working.current = true;
    // EA-19 U2：从这一下起记下用户的点按，回到列表后多按的几下不会点开别的客户。
    startDeleteTapGuard();
    setPhase("deleting");
    setFailure(null);
    try {
      await apiRequest(`/leads/${leadId}`, { method: "DELETE" });
      finish();
    } catch (error) {
      if (isRejection(error) && !(error instanceof ApiError && error.status === 404)) {
        working.current = false;
        setPhase("idle");
        setFailure({ kind: "rejected", message: withoutRefresh(error.message) });
      } else if (error instanceof ApiError && error.status === 404) {
        // 已经被删除（例如另一台设备刚删了）：结果和想要的一样，按成功处理。
        finish();
      } else await recheck(true);
    }
  }

  const summary = load.kind === "ready" ? load.summary : null;
  const others = (summary?.others_record_count ?? 0) > 0;
  const busy = phase !== "idle";
  const unknown = failure?.kind === "unknown";
  let label = others ? "仍然删除" : "删除客户";
  if (failure?.kind === "still_there") label = "再删除一次";
  if (unknown) label = "重新确认";
  if (phase === "deleting" || phase === "done") label = "正在删除";
  if (phase === "checking") label = "正在确认…";

  const description = !summary ? undefined : summary.record_count > 0 ? (
    <>
      <p className="m-0">这位客户的资料和 {summary.record_count} 条记录会一起删除，不能恢复。</p>
      <p className="m-0 mt-2">{NOTES_SENTENCE}</p>
    </>
  ) : (
    "这位客户的资料会被删除，不能恢复。"
  );

  return (
    <Sheet
      open={open}
      onClose={onClose}
      busy={busy}
      title={name ? `删除 ${name}？` : "删除这位客户？"}
      description={description}
    >
      <div className="flex flex-col gap-3">
        {load.kind === "loading" ? (
          <p role="status" className="m-0 text-meta text-muted">
            正在读取…
          </p>
        ) : null}
        {load.kind === "failed" ? (
          <Banner
            tone="alert"
            title="读取不到这位客户的记录情况。"
            action={<BannerAction onClick={() => void read()}>重新读取</BannerAction>}
          >
            {FAILURE_TEXT[load.reason]}
          </Banner>
        ) : null}
        {summary && others && !failure ? (
          <Banner tone="warn" title={`其中 ${summary.others_record_count} 条是别人录的`}>
            {recordersLine(summary.other_recorders, summary.other_recorder_count)}
          </Banner>
        ) : null}
        {failure?.kind === "rejected" ? (
          <Banner tone="alert" title="没有删除">
            {failure.message}
          </Banner>
        ) : null}
        {failure?.kind === "still_there" ? (
          <Banner tone="alert" title="没有删除成功">
            这位客户还在，请再删除一次。
          </Banner>
        ) : null}
        {unknown ? (
          <Banner tone="alert" title="没能确认是否删除成功">
            {deleteUnclearReason(failure.cause)}
          </Banner>
        ) : null}
        <Button
          variant={unknown ? "primary" : "danger-solid"}
          size="lg"
          block
          loading={busy}
          disabled={!summary}
          onClick={() => void (unknown ? recheck() : confirm())}
        >
          {label}
        </Button>
        {!unknown ? (
          <Button variant="ghost" block onClick={onClose}>
            先不删除
          </Button>
        ) : null}
      </div>
    </Sheet>
  );
}

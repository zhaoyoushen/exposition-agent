"use client";

import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";
import type { DeleteEffect } from "@/lib/lead-fields";
import { deleteUnclearReason, type FailureCause } from "@/lib/request-failure";

/** 删除面板的进行状态：idle / 正在删除 / 结果不明确、正在重新读取。 */
export type DeletePhase = "idle" | "deleting" | "checking";

/**
 * 删除失败的三种情况（Designer PR #41 复核第 3 处）：
 * - rejected：服务器明确拒绝（4xx），显示它给的原因；
 * - still_there：结果不明确，重新读取后记录还在 → “再删除一次”；
 * - unknown：重新读取也失败 → “重新确认”（只重新读取，不再发删除），不显示“先不删除”。
 */
export type DeleteFailure =
  | { kind: "rejected"; message: string }
  | { kind: "still_there" }
  | { kind: "unknown"; cause: FailureCause };

/**
 * 删除一条记录的二次确认（EA-06b，states.md §4.2 F）。
 *
 * 正文按服务器给的删除后果 ``effect`` 选（读取时的建议，真正结果由服务器在客户锁内决定，
 * 删除后页面重新读取客户）；``edited``：待确认资料手动改过（revision 大于 1）或表单里有
 * 没保存的修改，这时加黄色提醒、主操作换成“仍然删除”。失败时红色横幅替换黄色提醒，
 * 同一屏只有一条横幅（states.md §8）。
 */
export function DeleteRecordSheet({
  sequence,
  effect,
  edited,
  phase,
  failure,
  onConfirm,
  onRecheck,
  onClose,
}: {
  sequence: number | null;
  effect: DeleteEffect;
  edited: boolean;
  phase: DeletePhase;
  failure: DeleteFailure | null;
  onConfirm: () => void;
  onRecheck: () => void;
  onClose: () => void;
}) {
  const warn = edited && effect !== "none" && !failure;
  const body =
    effect === "rebuild"
      ? "这条记录的原文会被删除，不能恢复。待确认的资料会按剩下的记录重新整理一遍。"
      : effect === "discard"
        ? "这条记录的原文会被删除，不能恢复。待确认的资料是根据它整理的，会一起删除。"
        : "这条记录的原文会被删除，不能恢复。已经整理出来的客户资料不会变。";
  const busy = phase !== "idle";
  const unknown = failure?.kind === "unknown";
  let label = edited && effect !== "none" ? "仍然删除" : "删除这条记录";
  if (failure?.kind === "still_there") label = "再删除一次";
  if (unknown) label = "重新确认";
  if (phase === "deleting") label = "正在删除";
  if (phase === "checking") label = "正在确认…";
  return (
    <Sheet
      open={sequence !== null}
      onClose={onClose}
      busy={busy}
      title={`删除第 ${sequence ?? ""} 条记录？`}
      description={body}
    >
      <div className="flex flex-col gap-3">
        {warn && (
          <Banner tone="warn" title="手动改过的内容会丢掉">
            {effect === "rebuild"
              ? "重新整理后，之前在待确认资料里手动改的字段要重新改。"
              : "待确认资料里手动改的字段会一起删除。"}
          </Banner>
        )}
        {failure?.kind === "rejected" && (
          <Banner tone="alert" title="没有删除">
            {failure.message}
          </Banner>
        )}
        {failure?.kind === "still_there" && (
          <Banner tone="alert" title="没有删除成功">
            这条记录还在，请再删除一次。
          </Banner>
        )}
        {failure?.kind === "unknown" && (
          <Banner tone="alert" title="没能确认是否删除成功">
            {deleteUnclearReason(failure.cause)}
          </Banner>
        )}
        <Button
          variant="danger-solid"
          size="lg"
          block
          loading={busy}
          onClick={unknown ? onRecheck : onConfirm}
        >
          {label}
        </Button>
        {!unknown && (
          <Button variant="ghost" block onClick={onClose}>
            先不删除
          </Button>
        )}
      </div>
    </Sheet>
  );
}

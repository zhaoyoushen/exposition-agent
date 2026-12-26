"use client";

import { useRef, useState } from "react";
import { withoutRefresh } from "@/lib/failure-text";
import { draftConflict, promptDecided, sendSplit, type DraftConflict } from "@/lib/draft-review";
import type { SplitPrompt } from "@/lib/lead-fields";
import { ApiError } from "@/lib/api-client";
import { checkReceipt, createSubmission, isUnclear, type QueryFailure } from "@/lib/submission";
import { Banner } from "../ui/banner";
import { Button } from "../ui/button";
import { Sheet } from "../ui/sheet";
import { useDecidedPanel, type DecidedSnapshot } from "./prompt-decided";

/**
 * 拆分前的确认面板（EA-12，states.md §3.1“拆分”，样稿 23-07 至 23-13）。
 *
 * 拆分会把记录从这位客户里拿走，不能自己撤销，所以先确认（二次确认的共同规则）。
 * 提交带编号（EA-22）：结果不明确时按编号查询，“再拆一次”复用同一个编号，所以即使第一次其实已经
 * 生效，重发也不会拆两次；“重新确认”只查询、不重新提交。
 */
type Phase =
  | { kind: "idle" }
  | { kind: "splitting" }
  | { kind: "checking" }
  | { kind: "rejected"; message: string }
  /** 别人已经拆分或选了“只有 1 位客户”：面板内容换成“已经被拆分了”（Designer 2026-12-24）。 */
  | { kind: "decided"; snapshot: DecidedSnapshot }
  | { kind: "not_done" }
  | { kind: "unknown"; reason: QueryFailure };

const REASON: Record<QueryFailure, string> = {
  no_response: "连接不上，请检查网络后重新确认。",
  timeout: "连接超时，请重新确认。",
  server_error: "服务暂时不可用，请稍后再试。",
  unreadable: "服务暂时不可用，请稍后再试。",
};

export function SplitSheet({
  open,
  prompt,
  manuallyEdited,
  shown,
  unsaved,
  timezone,
  onClose,
  onDone,
  onDecided,
  onConflict,
  onStale,
  onReload,
  onDeleted,
}: {
  open: boolean;
  prompt: SplitPrompt;
  /** 待确认的资料手动改过（revision 大于 1 或表单有没保存的修改）：加黄色提醒。 */
  manuallyEdited: boolean;
  /** 页面显示的那份草稿：拆分请求带上它（增补 C.9）。 */
  shown: { id: string; revision: number };
  /** 表单有没保存的修改：“已经被拆分了”面板打开时记下，正文最后加一句。 */
  unsaved: boolean;
  onClose: () => void;
  /** 拆分成功（或查询确认已处理）：参数是副本条数。 */
  onDone: (copies: number) => void;
  /** 内容换成“已经被拆分了”：调用方停住表单，后台读取不再替换页面（面板内容不变）。 */
  onDecided: () => void;
  /**
   * 服务器说草稿这段时间变了（409 DRAFT_STATE_CHANGED）：调用方关掉拆分面板，按确认被拒绝时
   * 同样的办法处理（冲突面板，或操作栏里那一行和按钮）。
   */
  onConflict: (conflict: DraftConflict) => void;
  /**
   * 提示已经不是当前的（409 SPLIT_PROMPT_STALE：重新整理换了提示，或同一条记录上别的提示被回答了）：
   * 调用方关掉面板、重新读取，走“有新的整理结果”的处理，和“不是”遇到过期提示同一条路。
   */
  onStale: () => void;
  timezone: string;
  /** “看最新的资料”：放弃修改、重新读取客户（见 prompt-decided.tsx）。 */
  onReload: () => Promise<void>;
  /** 读取 404：客户随拆分删除了。 */
  onDeleted: () => void;
}) {
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const submission = useRef(createSubmission());
  const count = prompt.copy_count;
  const decided = phase.kind === "decided" ? phase.snapshot : null;
  const decidedPanel = useDecidedPanel({
    snapshot: decided,
    timezone,
    onReload,
    onDeleted,
  });
  const busy = phase.kind === "splitting" || phase.kind === "checking";

  async function split() {
    setPhase({ kind: "splitting" });
    try {
      const result = await sendSplit(prompt.id, submission.current.id(), shown);
      submission.current.finish();
      setPhase({ kind: "idle" });
      onDone(result.copies?.length ?? count);
    } catch (error) {
      if (isUnclear(error)) {
        // 没有回应、超时或 5xx：可能已经拆了，只是回应没传回来。先按编号查询（主按钮“正在确认…”）。
        await recheck();
        return;
      }
      // 明确的拒绝：服务器已经回滚，下一次是新的操作。
      submission.current.finish();
      const changed = draftConflict(error);
      if (changed) {
        setPhase({ kind: "idle" });
        onConflict(changed);
        return;
      }
      if (error instanceof ApiError && error.code === "SPLIT_PROMPT_STALE") {
        setPhase({ kind: "idle" });
        onStale();
        return;
      }
      const other = promptDecided(error);
      if (other) {
        // 面板内容整个换掉：标题、正文、按钮都换，黄色提醒和红条都不再显示。
        setPhase({
          kind: "decided",
          snapshot: { decided: other, entry: "split", copyCount: count, unsaved },
        });
        onDecided();
        return;
      }
      setPhase({
        kind: "rejected",
        message:
          error instanceof ApiError ? withoutRefresh(error.message) : "没有拆分成功，请再试一次。",
      });
    }
  }

  async function recheck() {
    setPhase({ kind: "checking" });
    const check = await checkReceipt(submission.current.id());
    if (check.status === "done") {
      submission.current.finish();
      setPhase({ kind: "idle" });
      onDone(count);
    } else if (check.status === "not_done") setPhase({ kind: "not_done" });
    else setPhase({ kind: "unknown", reason: check.reason });
  }

  const extra = [
    prompt.other_recorder_names.length
      ? `拆开后录入人会显示成你，不再是 ${prompt.other_recorder_names.join("、")}。`
      : null,
    prompt.deletes_customer ? "这位客户没有别的记录，会一起删除。" : null,
  ].filter(Boolean);

  const problem =
    phase.kind === "rejected" ? (
      <Banner tone="alert" title={phase.message} />
    ) : phase.kind === "not_done" ? (
      <Banner tone="alert" title="没有拆分成功">
        请再试一次。
      </Banner>
    ) : phase.kind === "unknown" ? (
      <Banner tone="alert" title="没能确认是否拆分成功">
        {REASON[phase.reason]}
      </Banner>
    ) : null;

  if (decided)
    return (
      <Sheet
        open={open}
        onClose={() => undefined}
        hideClose
        focusTitle
        busy={decidedPanel.busy}
        title={decidedPanel.title}
        description={decidedPanel.description}
      >
        {decidedPanel.children}
      </Sheet>
    );

  return (
    <Sheet
      open={open}
      onClose={() => {
        if (!busy) onClose();
      }}
      busy={busy}
      title={`拆成 ${count} 条？`}
      description={
        <>
          <p className="m-0">
            这条记录会从这位客户里拿走，复制成 {count}{" "}
            条放进你的待处理，逐条删掉不属于那位客户的文字后再分别整理。
          </p>
          {extra.map((line) => (
            <p key={line} className="m-0 mt-2">
              {line}
            </p>
          ))}
        </>
      }
    >
      <div className="grid gap-2">
        {problem ??
          (manuallyEdited ? (
            <Banner tone="warn" title="手动改过的内容会丢掉">
              拆分后，待确认资料里手动改的字段不会带过去。
            </Banner>
          ) : null)}
        {phase.kind === "unknown" || phase.kind === "checking" ? (
          <Button
            size="lg"
            block
            loading={phase.kind === "checking"}
            onClick={() => void recheck()}
          >
            {phase.kind === "checking" ? "正在确认…" : "重新确认"}
          </Button>
        ) : (
          <Button
            variant="danger-solid"
            size="lg"
            block
            loading={phase.kind === "splitting"}
            onClick={() => void split()}
          >
            {phase.kind === "splitting"
              ? "正在拆分…"
              : phase.kind === "not_done"
                ? "再拆一次"
                : `拆成 ${count} 条`}
          </Button>
        )}
        {phase.kind === "unknown" || phase.kind === "checking" ? null : (
          <Button variant="ghost" block onClick={onClose}>
            先不拆
          </Button>
        )}
      </div>
    </Sheet>
  );
}

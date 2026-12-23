"use client";

import { useCallback, useRef, useState } from "react";
import type { ApiError } from "./api-client";
import {
  checkReceipt,
  createSubmission,
  submitWithReceipt,
  type QueryFailure,
  type ReceiptQuery,
  type SubmitOutcome,
} from "./submission";
import type { FailureReason } from "./team-api";

/**
 * 带回执的保存在页面上的状态（EA-20 接入 EA-22，states.md 通用规则“提交后结果不明确”）：
 *
 * - `phase`：`saving` 请求在路上（主按钮“正在保存/正在创建”）；`checking` 结果不明确、正在按编号
 *   查询（主按钮“正在确认…”）。两种都锁住输入。
 * - `problem`：`rejected` 服务器明确拒绝；`not_done` 查询确认没有处理（“没 X 成功，请再试一次”）；
 *   `unknown` 查询也失败（主按钮换成“重新确认”，只再查询一次，不重新提交）。
 *
 * 编号的持有（ADR 0014 第 7 节）：一次用户操作一个编号。成功或明确拒绝后换新编号；没有处理、
 * 没能确认时保留，下一次“保存”或“重新确认”用同一个编号，所以即使第一次其实生效了，重发也不会重复。
 * `unknown` 期间页面把表单设为只读：查询可能随后确认“已经处理”，那时表单里的新修改并没有提交。
 *
 * .NET 类比：像一个持有 `Guid` 幂等键的小型状态机（ViewModel），`useRef` 保存跨渲染不变的编号对象，
 * `useState` 保存驱动界面重画的阶段。
 */
export type SavePhase = "idle" | "saving" | "checking";
export type SaveProblem =
  | { kind: "rejected"; error: ApiError }
  | { kind: "not_done" }
  | { kind: "unknown"; reason: QueryFailure };

/** 回执工具的查询失败原因 → 界面原因句的键（team-api 的 FAILURE_TEXT、RECHECK_TEXT）。 */
export function reasonKey(reason: QueryFailure): FailureReason {
  if (reason === "no_response") return "network";
  if (reason === "server_error") return "server";
  return reason;
}

/** `done`：服务器直接返回了结果（result 有值）或查询确认已经处理（result 为 undefined，页面要重新读取）。 */
export type SaveDone<T> = { done: true; result?: T } | { done: false; problem: SaveProblem };

export function useReceiptSave<T>(query?: ReceiptQuery) {
  const submission = useRef(createSubmission());
  const [phase, setPhase] = useState<SavePhase>("idle");
  const [problem, setProblem] = useState<SaveProblem | null>(null);

  const apply = useCallback((outcome: SubmitOutcome<T>): SaveDone<T> => {
    if (outcome.status === "succeeded") {
      setProblem(null);
      return { done: true, result: outcome.result };
    }
    if (outcome.status === "confirmed") {
      setProblem(null);
      return { done: true };
    }
    const problem: SaveProblem =
      outcome.status === "rejected"
        ? { kind: "rejected", error: outcome.error }
        : outcome.status === "not_done"
          ? { kind: "not_done" }
          : { kind: "unknown", reason: outcome.reason };
    setProblem(problem);
    return { done: false, problem };
  }, []);

  /** 用当前编号提交；结果不明确时自动按编号查询。 */
  const save = useCallback(
    async (send: (id: string) => Promise<T>): Promise<SaveDone<T>> => {
      setPhase("saving");
      setProblem(null);
      try {
        // 查询开始时主按钮改成“正在确认…”：包一层 send，失败的那一刻切换阶段。
        const outcome = await submitWithReceipt(
          submission.current,
          async (id) => {
            try {
              return await send(id);
            } catch (error) {
              setPhase("checking");
              throw error;
            }
          },
          query,
        );
        return apply(outcome);
      } finally {
        setPhase("idle");
      }
    },
    [apply, query],
  );

  /** “重新确认”：只按同一个编号再查询一次，不重新提交。 */
  const recheck = useCallback(async (): Promise<SaveDone<T>> => {
    setPhase("checking");
    try {
      const check = await checkReceipt(submission.current.id(), query);
      if (check.status === "done") submission.current.finish();
      return apply(
        check.status === "done"
          ? { status: "confirmed" }
          : check.status === "not_done"
            ? { status: "not_done" }
            : check,
      );
    } finally {
      setPhase("idle");
    }
  }, [apply, query]);

  /** 页面自己发现的问题（例如前端校验）不涉及编号；这里只清掉上一次的结果。 */
  const clearProblem = useCallback(() => setProblem(null), []);

  return {
    phase,
    problem,
    busy: phase !== "idle",
    /** 查询也失败：主按钮是“重新确认”，表单只读。 */
    unknown: problem?.kind === "unknown",
    save,
    recheck,
    clearProblem,
  };
}

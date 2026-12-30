import { withoutRefresh } from "@/lib/failure-text";
import { RECHECK_TEXT } from "@/lib/team-api";
import { reasonKey, type SaveProblem } from "@/lib/use-receipt-save";
import { Banner } from "./banner";

/**
 * 带回执的保存失败时内容区顶部的红色横幅（states.md 通用规则“提交后结果不明确”、§0、§7）：
 *
 * - 明确的拒绝：标题是服务器给的原因；回答读不懂时是“服务暂时不可用”，不叫用户刷新（`withoutRefresh`）；
 * - 确认没有处理：“没{verb}成功，请再试一次。”，正文是保留说明；
 * - 查询也失败：“没能确认是否{verb}成功”，正文是跟着“重新确认”说的原因句加保留说明
 *   （没有回应时“连接不上，请检查网络后重新确认。你的修改还在这一页。”）。
 *
 * `verb`：“建”或“保存”；`keep`：“填的内容还在。”或“你的修改还在这一页。”。
 */
export function SaveProblemBanner({
  problem,
  verb,
  keep,
  className,
}: {
  problem: SaveProblem | null;
  verb: string;
  keep: string;
  className?: string;
}) {
  if (!problem) return null;
  if (problem.kind === "rejected")
    return (
      <Banner tone="alert" title={withoutRefresh(problem.error.message)} className={className} />
    );
  if (problem.kind === "not_done")
    return (
      <Banner tone="alert" title={`没${verb}成功，请再试一次。`} className={className}>
        {keep}
      </Banner>
    );
  return (
    <Banner tone="alert" title={`没能确认是否${verb}成功`} className={className}>
      {RECHECK_TEXT[reasonKey(problem.reason)]}
      {keep}
    </Banner>
  );
}

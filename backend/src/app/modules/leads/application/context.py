"""有界客户上下文：数据库历史与发送给模型的窗口分开管理。

这里控制的是字符预算，不冒充精确 token 计数。确认资料/当前草稿和本条原文
永不裁剪；历史仅保留最近的完整消息，更早部分由摘要编排补入，遗漏量明确记录。

``team`` 是当前团队的公司背景和产品术语（ADR 0014 第 9 节，原来存放在个人 profile）。
``total_previous`` 是此前实际存在的记录条数；删除记录会留空号，不能用 ``sequence - 1``。
``inputs`` 是本次运行的新记录（EA-05/06 起可以多条）；历史只取第一条输入之前的记录。
"""

from app.modules.leads.application.contracts import ExtractionInput, LeadFieldsV1, stored_fields


class ContextBuilder:
    history_char_budget = 12000
    history_count_budget = 10

    def build(
        self,
        inputs: list[dict],
        lead: dict,
        draft: dict | None,
        exhibition: dict,
        team: dict,
        previous: list[dict],
        total_previous: int,
    ) -> ExtractionInput:
        remaining, selected = self.history_char_budget, []
        for item in reversed(previous):
            if len(selected) >= self.history_count_budget or len(item["content"]) > remaining:
                break
            selected.append(
                {
                    "sequence": item["sequence"],
                    "content": item["content"],
                    "recorded_at": item["recorded_at"].isoformat(),
                }
            )
            remaining -= len(item["content"])
        baseline = draft["candidate_data"] if draft else lead["confirmed_data"]
        if baseline is not None:
            # 已存资料不合规时给出明确的 409，而不是在模型调用前抛 500。
            baseline = stored_fields(baseline)
        trigger = inputs[-1]
        return ExtractionInput(
            content=combined_content(inputs),
            # 相对日期（“明天”“下周三”）按记录的采集时间解析（EA-08 验收 14）：
            # 断网几天后才同步的记录，日期也不能算错。采集时间被校正过（手机时钟错乱）时
            # 它就是服务器收到的时间（验收 15）。
            recorded_at=trigger.get("captured_at") or trigger["recorded_at"],
            timezone=exhibition["timezone"],
            exhibition_name=exhibition["name"],
            company_background=team["company_background"],
            product_glossary=team["product_glossary"],
            baseline=baseline,
            history=tuple(reversed(selected)),
            omitted_history_count=total_previous - len(selected),
            unsummarized_history_count=total_previous - len(selected),
            inputs=tuple(
                {
                    "sequence": item["sequence"],
                    "content": item["content"],
                    "recorded_at": item["recorded_at"].isoformat(),
                    "captured_at": (item.get("captured_at") or item["recorded_at"]).isoformat(),
                }
                for item in inputs
            ),
        )


def combined_content(inputs: list[dict]) -> str:
    """一条输入时原样返回（与 EA-05 之前完全相同）；多条时按序号拼接并标出采集时间。

    现有提示词说“本条 content”。多条记录一起整理时，把它们按时间顺序放进同一个
    content，提示词不用改，prompt_version 仍然如实；每条的采集时间同时在 ``inputs`` 里。
    """
    if len(inputs) == 1:
        return inputs[0]["content"]
    return "\n\n".join(
        f"[第 {item['sequence']} 条，"
        f"{(item.get('captured_at') or item['recorded_at']).isoformat()}]\n{item['content']}"
        for item in inputs
    )


def merge_changes(
    baseline: dict | None, candidate: LeadFieldsV1, changed_fields: tuple[str, ...] | None
) -> dict:
    """null 只有列在变更名单里才清空；名单外字段保留基线，防止遗漏导致数据丢失。"""
    proposed = candidate.model_dump(mode="json")
    if baseline is None:
        return proposed
    if changed_fields is None or len(set(changed_fields)) != len(changed_fields):
        raise ValueError("An update must explicitly list unique changed_fields")
    if not set(changed_fields) <= set(LeadFieldsV1.model_fields):
        raise ValueError("Unknown changed field")
    return LeadFieldsV1.model_validate(
        {
            **baseline,
            **{key: proposed[key] for key in changed_fields},
        }
    ).model_dump(mode="json")

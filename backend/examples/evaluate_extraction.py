"""用固定虚构样例评估真实提取适配器；默认只校验，不调用网络。

显式 --run 才消费模型额度。报告逐条保存，失败仅记录安全错误码；
expected 是部分字段断言，checks 是人工待办，不能据此宣称完整事实验收通过。
"""

import argparse
import asyncio
import json
import sys
from datetime import UTC, datetime
from pathlib import Path
from time import perf_counter
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from app.modules.leads.application.context import merge_changes  # noqa: E402
from app.modules.leads.application.contracts import (  # noqa: E402
    ExtractionFailed,
    ExtractionInput,
    LeadExtractor,
    LeadFieldsV1,
    version_family,
)
from app.modules.leads.infrastructure.model_factory import (  # noqa: E402
    create_models,
    model_configured,
)
from app.shared.infrastructure.config import Settings  # noqa: E402

DEFAULT_CASES = Path(__file__).resolve().parents[1] / "tests/fixtures/extraction_cases.json"
#: EA-12 多位客户语料（虚构）。用 ``--cases`` 指定，配合 ``--prompt-version lead-extraction-v2``。
MULTI_CUSTOMER_CASES = (
    Path(__file__).resolve().parents[1] / "tests/fixtures/multi_customer_cases.json"
)
#: 一次真实运行最多花多少次模型调用（含格式修复和请求内重试）；到了就停，报告标未完成。
DEFAULT_MAX_CALLS = 200


class EvaluationCase(BaseModel):
    """校验评估数据，避免错拼字段和无时区日期导致虚假的通过结果。"""

    model_config = ConfigDict(extra="forbid")
    name: str = Field(min_length=1)
    input: str = Field(min_length=1)
    expected: dict = Field(default_factory=dict)
    checks: list[str] = Field(default_factory=list)
    baseline: dict | None = None
    #: EA-12：这段输入是否应该提示“多位客户”（识别到两位及以上买方客户）。None = 不检查。
    multiple_customers: bool | None = None
    recorded_at: datetime = datetime(2026, 9, 12, 10, tzinfo=UTC)
    timezone: str = "Europe/Paris"

    @field_validator("recorded_at")
    @classmethod
    def aware_time(cls, value: datetime) -> datetime:
        if value.utcoffset() is None:
            raise ValueError("recorded_at 必须包含时区")
        return value

    @field_validator("timezone")
    @classmethod
    def valid_timezone(cls, value: str) -> str:
        ZoneInfo(value)
        return value

    @model_validator(mode="after")
    def validate_fields(self):
        empty = dict.fromkeys(LeadFieldsV1.model_fields)
        for value in (self.expected, self.baseline):
            if value is not None:
                LeadFieldsV1.model_validate({**empty, **value})
        if not self.expected and not self.checks and self.multiple_customers is None:
            raise ValueError("样例必须有自动断言或人工检查项")
        return self

    def source(self) -> ExtractionInput:
        """以固定输入构建业务 DTO；部分基线补 null，不读取真实客户数据库。"""
        baseline = None
        if self.baseline is not None:
            baseline = LeadFieldsV1.model_validate(
                {**dict.fromkeys(LeadFieldsV1.model_fields), **self.baseline}
            ).model_dump(mode="json")
        return ExtractionInput(
            self.input,
            self.recorded_at,
            self.timezone,
            "虚构回归展",
            "我们生产环保购物袋。",
            "organic cotton tote bag：有机棉手提袋",
            baseline=baseline,
        )


def load_cases(path: Path) -> list[EvaluationCase]:
    """在任何付费调用之前检查整个样例集及名称唯一性。"""
    cases = [EvaluationCase.model_validate(item) for item in json.loads(path.read_text("utf-8"))]
    if not cases or len({case.name for case in cases}) != len(cases):
        raise ValueError("样例不能为空且名称必须唯一")
    return cases


async def evaluate(case: EvaluationCase, extractor: LeadExtractor) -> dict:
    """复用真实适配器和增量合并；一次样例总预算与业务请求相同为 75 秒。"""
    started = perf_counter()
    row = {"name": case.name, "manual_checks": case.checks, "manual_review": "pending"}
    try:
        source = case.source()
        async with asyncio.timeout(75):
            result = await extractor.extract(source)
        actual = merge_changes(source.baseline, result.fields, result.changed_fields)
        expected = LeadFieldsV1.model_validate(
            {**dict.fromkeys(LeadFieldsV1.model_fields), **case.expected}
        ).model_dump(mode="json")
        mismatches = {
            key: {"expected": expected[key], "actual": actual[key]}
            for key in case.expected
            if expected[key] != actual[key]
        }
        # EA-12：只有检测多位客户的版本组（v2）才有 customers；v1 不比较这一项。
        checked = bool(case.expected)
        if case.multiple_customers is not None and result.customers is not None:
            checked = True
            detected = len(result.customers) >= 2
            if detected != case.multiple_customers:
                mismatches["multiple_customers"] = {
                    "expected": case.multiple_customers,
                    "actual": detected,
                }
        row.update(
            status="failed" if mismatches else ("passed" if checked else "review_required"),
            actual=actual,
            mismatches=mismatches,
            model_id=result.model_id,
            calls=result.calls,
            token_usage=result.token_usage,
            changed_fields=result.changed_fields,
            customers=result.customers,
        )
    except (ExtractionFailed, TimeoutError) as exc:
        row.update(
            status="error",
            error_code=getattr(exc, "code", "EXTRACTION_TIMEOUT"),
            calls=getattr(exc, "calls", 1),
        )
    row["latency_ms"] = round((perf_counter() - started) * 1000)
    return row


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    parser.add_argument("--run", action="store_true", help="调用真实模型，会消耗额度")
    parser.add_argument("--model", help="覆盖本次模型 ID，不修改环境配置")
    parser.add_argument(
        "--provider",
        choices=["openrouter", "deepseek", "ollama"],
        help="覆盖本次供应商，不修改环境配置",
    )
    parser.add_argument(
        "--prompt-version",
        choices=["lead-extraction-v1", "lead-extraction-v2"],
        help="覆盖本次提示词和输出 schema 的版本组（EA-12 检测用 v2），不修改环境配置",
    )
    parser.add_argument(
        "--max-calls",
        type=int,
        default=DEFAULT_MAX_CALLS,
        help=f"本次最多花多少次模型调用，到了就停（默认 {DEFAULT_MAX_CALLS}）",
    )
    parser.add_argument("--limit", type=int, default=None)
    parser.add_argument("--output", type=Path, help="真实调用必填；新建 JSON 报告，拒绝覆盖")
    args = parser.parse_args()
    if args.limit is not None and args.limit < 1:
        parser.error("--limit 必须为正整数")
    if args.max_calls < 1:
        parser.error("--max-calls 必须为正整数")
    try:
        cases = load_cases(args.cases)
    except (ValueError, OSError, KeyError):
        parser.error("样例文件无效，请检查字段、日期、时区和唯一名称")
    cases = cases[: args.limit]
    if not args.run:
        print(f"已校验 {len(cases)} 条样例；未调用模型，未执行事实验收。")
        return 0
    if args.output is None:
        parser.error("--run 必须指定 --output")
    overrides = {}
    if args.provider:
        overrides["ai_provider"] = args.provider
    if args.model:
        overrides["extraction_model"] = args.model
    if args.prompt_version:
        overrides["prompt_version"] = args.prompt_version
    settings = Settings(**overrides)
    model = settings.extraction_model
    if not model_configured(settings):
        print("缺少所选供应商的密钥或 EXTRACTION_MODEL；未调用模型。")
        return 2
    extractor, _ = create_models(settings)
    # 评估脚本没有运行级的自动重试，保留请求内的瞬态重试（应用里关闭，见 structured.py）。
    extractor.retry_transient = True
    report = {
        "started_at": datetime.now(UTC).isoformat(),
        "requested_model": model,
        "provider": settings.ai_provider,
        "prompt_version": settings.prompt_version,
        "update_prompt_version": version_family(settings.prompt_version).update,
        "schema_versions": [
            version_family(settings.prompt_version).new_schema,
            version_family(settings.prompt_version).patch_schema,
        ],
        "max_calls": args.max_calls,
        "cases": [case.model_dump(mode="json") for case in cases],
        "results": [],
        "completed": False,
        "manual_review": "pending",
    }
    # 先独占创建可写报告，再调用模型；每条落盘，意外中断保留已完成结果。
    with args.output.open("x", encoding="utf-8") as output:

        def save() -> None:
            output.seek(0)
            json.dump(report, output, ensure_ascii=False, indent=2)
            output.truncate()
            output.flush()

        save()
        spent = 0
        for case in cases:
            if spent >= args.max_calls:
                report["stopped_at_max_calls"] = spent
                save()
                print(f"已用 {spent} 次模型调用，达到上限 {args.max_calls}，停止。")
                return 1
            row = await evaluate(case, extractor)
            spent += row.get("calls") or 0
            report["results"].append(row)
            report["calls_spent"] = spent
            save()
            print(f"{len(report['results'])}/{len(cases)} {row['status']}")
        report["completed"] = True
        report["automatic_failures"] = sum(
            row["status"] in {"failed", "error"} for row in report["results"]
        )
        save()
    print("报告已保存；自动断言通过不代表人工事实核对或端到端验收通过。")
    return 1 if report["automatic_failures"] else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))

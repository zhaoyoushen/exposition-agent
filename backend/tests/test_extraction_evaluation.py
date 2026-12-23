"""回归工具的离线测试；只验证评分与失败语义，不证明模型质量。"""

import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import SecretStr, ValidationError

from app.modules.leads.application.contracts import ExtractionFailed, ExtractionResult, LeadFieldsV1

spec = importlib.util.spec_from_file_location(
    "evaluation", Path(__file__).parents[1] / "examples/evaluate_extraction.py"
)
evaluation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evaluation)


class Extractor:
    def __init__(self, result):
        self.result = result

    async def extract(self, source):
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def result(**values):
    return ExtractionResult(
        LeadFieldsV1.model_validate({**dict.fromkeys(LeadFieldsV1.model_fields), **values}),
        "offline-test",
        {},
        1,
        ("contact_details",),
    )


def test_corpus_valid_and_covers_updates():
    cases = evaluation.load_cases(evaluation.DEFAULT_CASES)
    assert len(cases) >= 30
    assert sum(case.baseline is not None for case in cases) >= 8
    for case in cases:
        assert case.source().recorded_at.utcoffset() is not None


@pytest.mark.parametrize(
    "extra",
    [
        {"expected": {"owner_id": "admin"}},
        {"recorded_at": "2026-09-12T10:00:00"},
        {"baseline": {"follow_up_date": "2026-02-30"}},
    ],
)
def test_invalid_cases_rejected_before_calls(extra):
    with pytest.raises(ValidationError):
        evaluation.EvaluationCase(name="bad", input="text", checks=["review"], **extra)


def test_scoring_uses_business_merge_and_keeps_review_pending():
    case = evaluation.EvaluationCase(
        name="clear",
        input="删除电话",
        baseline={"contact_name": "John", "contact_details": "123"},
        expected={"contact_name": "John", "contact_details": None},
    )
    row = asyncio.run(evaluation.evaluate(case, Extractor(result(contact_name="wrong"))))
    assert row["status"] == "passed"
    assert row["actual"]["contact_name"] == "John"
    assert row["manual_review"] == "pending"


def test_mismatch_manual_only_and_failure_are_distinct():
    case = evaluation.EvaluationCase(name="name", input="John", expected={"contact_name": "John"})
    row = asyncio.run(evaluation.evaluate(case, Extractor(result(contact_name="Alice"))))
    assert row["status"] == "failed"
    assert row["mismatches"]["contact_name"]["actual"] == "Alice"
    manual = evaluation.EvaluationCase(name="review", input="text", checks=["保留数量单位"])
    assert (
        asyncio.run(evaluation.evaluate(manual, Extractor(result())))["status"] == "review_required"
    )
    for error in (ExtractionFailed("PROVIDER_UNAVAILABLE"), TimeoutError()):
        row = asyncio.run(evaluation.evaluate(case, Extractor(error)))
        assert row["status"] == "error"
        assert "actual" not in row


def test_multi_customer_corpus_and_check():
    """EA-12 语料：虚构、可离线校验；v2 结果才比较 multiple_customers，v1 不比较。"""
    cases = evaluation.load_cases(evaluation.MULTI_CUSTOMER_CASES)
    assert len(cases) == 24
    assert sum(case.multiple_customers for case in cases) == 15
    assert sum(case.baseline is not None for case in cases) == 6
    case = cases[0]
    two = ({"name": "Lena", "detail": None}, {"name": "Marco", "detail": None})
    v2 = result()
    passed = ExtractionResult(v2.fields, "offline-test", {}, 1, None, two)
    missed = ExtractionResult(v2.fields, "offline-test", {}, 1, None, two[:1])
    assert asyncio.run(evaluation.evaluate(case, Extractor(passed)))["status"] == "passed"
    row = asyncio.run(evaluation.evaluate(case, Extractor(missed)))
    assert row["status"] == "failed"
    assert row["mismatches"]["multiple_customers"] == {"expected": True, "actual": False}
    v1 = ExtractionResult(v2.fields, "offline-test", {}, 1, None, None)
    assert asyncio.run(evaluation.evaluate(case, Extractor(v1)))["status"] == "review_required"


def test_cli_report_and_no_overwrite(tmp_path, monkeypatch):
    cases = tmp_path / "cases.json"
    cases.write_text(
        json.dumps(
            [
                {"name": "one", "input": "John", "expected": {"contact_name": "John"}},
                {"name": "two", "input": "Alice", "expected": {"contact_name": "Alice"}},
            ]
        ),
        encoding="utf-8",
    )
    output = tmp_path / "report.json"
    monkeypatch.setattr(
        evaluation.sys,
        "argv",
        [
            "evaluate",
            "--run",
            "--cases",
            str(cases),
            "--output",
            str(output),
        ],
    )
    monkeypatch.setattr(
        evaluation,
        "Settings",
        lambda **kwargs: SimpleNamespace(
            ai_provider="openrouter",
            deepseek_api_key=SecretStr(""),
            openrouter_api_key=SecretStr("offline-test"),
            extraction_model="offline-test",
            prompt_version="lead-extraction-v1",
        ),
    )
    calls = []

    class CheckingExtractor:
        async def extract(self, source):
            # 第二条启动前，第一条结果必须已落盘，且报告仍标为未完成。
            saved = json.loads(output.read_text("utf-8"))
            assert len(saved["results"]) == len(calls)
            assert saved["completed"] is False
            calls.append(source.content)
            return result(contact_name="John")

    monkeypatch.setattr(evaluation, "create_models", lambda *args: (CheckingExtractor(), None))
    assert asyncio.run(evaluation.main()) == 1
    saved = json.loads(output.read_text("utf-8"))
    assert saved["completed"] is True
    assert saved["automatic_failures"] == 1
    assert saved["manual_review"] == "pending"
    original = output.read_bytes()
    with pytest.raises(FileExistsError):
        asyncio.run(evaluation.main())
    assert output.read_bytes() == original
    assert len(calls) == 2

"""日期计算的离线回归：跨午夜、夏令时与增量资料保护，不验证模型理解能力。"""

from dataclasses import replace
from datetime import datetime

import pytest
from test_lead_contracts import sample_fields, source

from app.modules.leads.application.contracts import LeadFieldsV1
from app.modules.leads.application.dates import resolve_follow_up_date


@pytest.mark.parametrize(
    "instant,zone,phrase,expected",
    [
        ("2026-09-13T23:30:00+00:00", "Europe/Paris", "明天", "2026-09-15"),
        ("2026-09-13T01:00:00+00:00", "America/Los_Angeles", "今天", "2026-09-12"),
        ("2026-03-28T23:30:00+00:00", "Europe/Paris", "tomorrow", "2026-03-30"),
        ("2026-10-25T00:30:00+00:00", "Europe/Paris", "明天", "2026-10-26"),
        ("2026-10-25T01:30:00+00:00", "Europe/Paris", "明天", "2026-10-26"),
        ("2026-12-31T18:00:00+00:00", "Asia/Shanghai", "昨天", "2026-12-31"),
        ("2028-02-28T10:00:00+00:00", "UTC", "后天", "2028-03-01"),
        ("2026-09-13T10:00:00+00:00", "UTC", "Tomorrow", "2026-09-14"),
    ],
)
def test_relative_date_uses_original_local_calendar(instant, zone, phrase, expected):
    request = replace(
        source(),
        content=f"联系日期：{phrase}。",
        recorded_at=datetime.fromisoformat(instant),
        timezone=zone,
    )
    candidate = LeadFieldsV1.model_validate(
        {**sample_fields(), "follow_up_date_raw": phrase, "follow_up_date": "2000-01-01"}
    )
    result = resolve_follow_up_date(request, candidate, None)
    assert result.follow_up_date.isoformat() == expected
    assert result.follow_up_date_raw == phrase
    assert candidate.follow_up_date.isoformat() == "2000-01-01"
    assert resolve_follow_up_date(request, candidate, None) == result


@pytest.mark.parametrize(
    "content,raw,date,baseline,changes",
    [
        ("明天联系", "明天", "2000-01-01", sample_fields(), ("quantity",)),
        ("明天联系", "明天", "2000-01-01", sample_fields(), ("follow_up_date",)),
        ("明天联系", "明天", None, None, None),
        ("下周联系", "下周", "2000-01-01", None, None),
        ("下周联系", "明天", "2000-01-01", None, None),
        ("Tomorrowland", "tomorrow", "2000-01-01", None, None),
        ("明天或后天", "明天或后天", "2000-01-01", None, None),
    ],
)
def test_unmentioned_ambiguous_and_unknown_dates_are_not_overwritten(
    content, raw, date, baseline, changes
):
    request = replace(source(), content=content, baseline=baseline)
    candidate = LeadFieldsV1.model_validate(
        {**sample_fields(), "follow_up_date_raw": raw, "follow_up_date": date}
    )
    assert resolve_follow_up_date(request, candidate, changes) is candidate


def test_explicit_date_update_and_naive_timestamp_rejection():
    request = replace(source(), content="明天", baseline=sample_fields())
    candidate = LeadFieldsV1.model_validate(
        {**sample_fields(), "follow_up_date_raw": "明天", "follow_up_date": "2000-01-01"}
    )
    changes = ("follow_up_date", "follow_up_date_raw")
    assert str(resolve_follow_up_date(request, candidate, changes).follow_up_date) == "2026-09-13"
    with pytest.raises(ValueError, match="timezone"):
        resolve_follow_up_date(
            replace(request, recorded_at=datetime(2026, 9, 12)), candidate, changes
        )

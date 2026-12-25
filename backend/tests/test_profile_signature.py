"""EA-10 签名上限（架构师 2026-12-25）：新写入最多 500 个码点，先去首尾空白再计。"""

import pytest
from pydantic import ValidationError

from app.modules.exhibitions.presentation.router import ProfileResponse, UpdateProfile


def test_signature_is_trimmed_before_counting_code_points():
    # 表情符号算 1 个，和页面的 Array.from(text).length 一致。
    body = UpdateProfile(email_signature="\n " + "😀" * 500 + " \n")
    assert body.email_signature == "😀" * 500


def test_longer_signature_is_rejected():
    with pytest.raises(ValidationError):
        UpdateProfile(email_signature="a" * 501)


def test_other_fields_can_be_saved_without_touching_an_old_long_signature():
    body = UpdateProfile(name="陈一")
    assert "email_signature" not in body.model_dump(exclude_unset=True)


def test_old_long_signature_is_still_readable():
    values = dict(name="", company_background="", product_glossary="", last_exhibition_id=None)
    row = ProfileResponse(email_signature="a" * 2000, can_edit_team_settings=False, **values)
    assert len(row.email_signature) == 2000

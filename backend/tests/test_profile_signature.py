"""EA-10 签名和英文姓名的上限（架构师 2026-12-25）：先去首尾空白再按码点计。"""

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
    values = dict(
        name="", sender_name="", company_background="", product_glossary="", last_exhibition_id=None
    )
    row = ProfileResponse(email_signature="a" * 2000, can_edit_team_settings=False, **values)
    assert len(row.email_signature) == 2000


def test_sender_name_is_trimmed_before_counting_code_points():
    assert UpdateProfile(sender_name=" " + "é" * 100 + "\n").sender_name == "é" * 100


@pytest.mark.parametrize("value", ["a" * 101, "Amy\nWang", "Amy\r\nWang", "Amy\u2028Wang"])
def test_long_or_multi_line_sender_name_is_rejected(value):
    # 换行会在邮件落款里多出一行，冒充公司名或签名那一行。
    with pytest.raises(ValidationError):
        UpdateProfile(sender_name=value)


def test_sender_name_can_be_cleared():
    assert UpdateProfile(sender_name="").model_dump(exclude_unset=True) == {"sender_name": ""}

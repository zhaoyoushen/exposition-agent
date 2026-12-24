"""测试辅助：带提交回执的写接口必须带前端生成的 ID（EA-22），这里默认补一个新的 UUID。

- ``POST /exhibitions`` → ``id``（直接作为展会 id）
- ``PATCH /exhibitions/{id}``、``PATCH /lead-drafts/{id}``、``POST /lead-drafts/{id}/confirm``
  → ``request_id``
- ``POST /leads/{id}/process`` → ``attempt_id``（EA-05/06 起按客户重新整理）
- ``POST /split-prompts/{id}/split`` → ``request_id``（EA-12 拆分）
- ``POST /me/pending/review`` → ``request_id``（EA-07 提交核对后的文字）
- ``PATCH /team``（EA-20 团队设置）→ ``request_id``

调用方已经写了这个字段（例如测试重放时故意复用同一个 ID）就原样保留。
只用于测试：生产前端按“每次用户操作一个 ID、重试复用”生成（apps/web/src/lib/submission.ts）。
"""

from __future__ import annotations

import re
from uuid import uuid4

_ID_FIELDS = (
    ("POST", re.compile(r"^/exhibitions$"), "id"),
    ("PATCH", re.compile(r"^/exhibitions/[^/]+$"), "request_id"),
    ("PATCH", re.compile(r"^/lead-drafts/[^/]+$"), "request_id"),
    ("POST", re.compile(r"^/lead-drafts/[^/]+/confirm$"), "request_id"),
    ("POST", re.compile(r"^/leads/[^/]+/process$"), "attempt_id"),
    ("POST", re.compile(r"^/split-prompts/[^/]+/split$"), "request_id"),
    ("POST", re.compile(r"^/me/pending/review$"), "request_id"),
    ("PATCH", re.compile(r"^/team$"), "request_id"),
)

REVIEW = "/me/pending/review"


def id_field(method: str, path: str) -> str | None:
    """返回这个接口要求的 ID 字段名；不是这些接口时返回 None。``path`` 不含 /api/v1。"""
    path = path.removeprefix("/api/v1").split("?", 1)[0]
    for verb, pattern, field in _ID_FIELDS:
        if method.upper() == verb and pattern.match(path):
            return field
    return None


def with_ids(method: str, path: str, body):
    """需要时给请求体补上新的 UUID（字符串）；返回新字典，不修改调用方的对象。"""
    field = id_field(method, path)
    if field is None or not isinstance(body, dict) or field in body:
        return body
    return {**body, field: str(uuid4())}


def review_body(
    message: dict, target: str, lead_id=None, *, content: str | None = None, request_id=None
) -> dict:
    """``POST /me/pending/review`` 的请求体（替代已删除的 ``/messages/{id}/resolve``）。

    ``content`` 缺省用这条记录现在的文字（等于“没改文字就开始整理”）。``request_id`` 缺省不写，
    由 ``with_ids`` 补新的；测试重放时传同一个。
    """
    body: dict = {
        "records": [{"message_id": str(message["id"]), "content": content or message["content"]}],
        "target": target,
    }
    if lead_id is not None:
        body["lead_id"] = str(lead_id)
    if request_id is not None:
        body["request_id"] = str(request_id)
    return body

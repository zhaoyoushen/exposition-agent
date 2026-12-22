"""把数据库的权限/状态错误翻译成领域异常；仓储和 UnitOfWork 共用一份映射。

数据库是第二道防线：服务层已按 ADR 0014 检查过权限，正常流程不会走到这里。
走到这里说明服务层漏检或出现并发变化，仍要返回稳定的 403/404/409，而不是 500。

映射规则（SQLSTATE 由 tb0001/tb0003 迁移中的函数和触发器抛出）：
- ``EA401``/``EA402``/``EA403`` → Forbidden，错误码取异常消息（如 ``FORBIDDEN_NOT_ADMIN``）；
- ``EA404`` → NotFound（邀请或成员不存在，不区分原因）；邀请无效时错误码为 ``INVITE_INVALID``；
- ``EA409`` → Conflict，错误码取异常消息（如 ``LAST_ADMIN``、``DRAFT_STATE_CHANGED``）；
  ``TEAM_SWITCH_BLOCKED:<原因>`` 取冒号后的原因作错误码
  （``HAS_OTHER_MEMBERS``/``HAS_CUSTOMER_DATA``），与服务层先判出的错误码一致；
- ``42501``（缺少列权限，或 INSERT/UPDATE 违反 RLS WITH CHECK）→ Forbidden(``FORBIDDEN``)；
- ``23505``（唯一约束）→ Conflict（沿用原有“操作标识已存在”的提示）；
- ``40P01``（死锁）/``40001``（串行化失败）→ Conflict(``RETRY``)：安全网，正常加锁顺序下不应出现，
  事务已回滚，客户端可以直接重试。
其他错误返回 None，由调用方原样抛出。
"""

from __future__ import annotations

from app.shared.domain.errors import TEAM_SWITCH_MESSAGES, Conflict, Forbidden, NotFound

_CONFLICT_MESSAGES = {
    "TEAM_CHANGED": "团队成员关系刚刚发生变化，请刷新后重试。",
    "LAST_ADMIN": "团队至少要保留一位管理员。",
    "CANNOT_REMOVE_SELF": "不能移除自己。",
    "DRAFT_STATE_CHANGED": "草稿已被确认或替代，请重新加载最新草稿。",
    "CONFIRMATION_INVALID": "确认内容与草稿不一致或版本已变化，请重新加载核对。",
}


def _sqlstate_and_message(error: BaseException) -> tuple[str | None, str]:
    """兼容 asyncpg（经 SQLAlchemy 包装）与 psycopg 两种驱动，取出 SQLSTATE 和主消息。"""
    orig = getattr(error, "orig", error)
    sqlstate = getattr(orig, "sqlstate", None) or getattr(orig, "pgcode", None)
    message = None
    cause = getattr(orig, "__cause__", None)
    if cause is not None:
        message = getattr(cause, "message", None)
    diag = getattr(orig, "diag", None)
    if message is None and diag is not None:
        message = getattr(diag, "message_primary", None)
    if message is None:
        # asyncpg 适配器的 str() 形如 "<class '...'>: LAST_ADMIN"；只取最后一段。
        message = str(orig).rsplit(": ", 1)[-1]
    return sqlstate, (message or "").strip()


def translate_db_error(error: BaseException) -> Exception | None:
    """返回对应的领域异常；不认识的错误返回 None。"""
    sqlstate, message = _sqlstate_and_message(error)
    if sqlstate in ("EA401", "EA402", "EA403"):
        return Forbidden(message or "FORBIDDEN")
    if sqlstate == "EA404":
        return NotFound("INVITE_INVALID" if message == "INVITE_INVALID" else "NOT_FOUND")
    if sqlstate == "EA409" and message.startswith("TEAM_SWITCH_BLOCKED:"):
        reason = message.split(":", 1)[1]
        return Conflict(TEAM_SWITCH_MESSAGES.get(reason, "暂时不能加入这个团队。"), reason)
    if sqlstate == "EA409":
        return Conflict(_CONFLICT_MESSAGES.get(message, "数据已变化，请重新加载后核对。"), message)
    if sqlstate == "42501":
        return Forbidden("FORBIDDEN")
    if sqlstate in ("40P01", "40001"):
        return Conflict("操作与其他请求同时发生，已取消，请重试。", "RETRY")
    if sqlstate == "23505":
        return Conflict("操作标识已存在，请重新加载后核对。")
    return None

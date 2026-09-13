"""可预期业务失败；领域层不认识 HTTP 状态码。"""


class InvalidInput(Exception):
    """业务值不合法，异常消息可安全展示给用户。"""


class NotFound(Exception):
    """资源不存在或不属于当前用户，两种情况对外保持一致。"""


class Conflict(Exception):
    """过时版本或幂等标识冲突，不能静默覆盖已有数据。"""

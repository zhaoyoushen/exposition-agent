"""可预期业务失败；领域层不认识 HTTP 状态码。

``code`` 是给前端分支用的稳定错误码（如 ``FORBIDDEN_NOT_CREATOR``）；
异常消息是可安全展示给用户的中文说明，不包含输入原文或 SQL。
"""


class InvalidInput(Exception):
    """业务值不合法，异常消息可安全展示给用户。"""


class NotFound(Exception):
    """资源不存在、不属于当前团队或对当前用户不可见，三种情况对外保持一致（404）。"""


class Conflict(Exception):
    """过时版本、幂等标识冲突或团队状态已变化，不能静默覆盖已有数据（409）。"""

    def __init__(self, message: str = "数据已变化，请重新加载后核对。", code: str = "CONFLICT"):
        super().__init__(message)
        self.code = code


class Forbidden(Exception):
    """资源可见但当前成员无权执行该操作（403）。

    与 NotFound 的区别：跨团队或不存在的 ID 一律 404，不泄露存在性；
    同一团队内“看得到但不能改”（例如成员确认别人的草稿）才返回 403。
    """

    def __init__(self, code: str, message: str = "你没有权限执行此操作。"):
        super().__init__(message)
        self.code = code

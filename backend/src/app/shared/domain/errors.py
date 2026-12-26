"""可预期业务失败；领域层不认识 HTTP 状态码。

``code`` 是给前端分支用的稳定错误码（如 ``FORBIDDEN_NOT_CREATOR``）；
异常消息是可安全展示给用户的中文说明，不包含输入原文或 SQL。
"""


class InvalidInput(Exception):
    """业务值不合法，异常消息可安全展示给用户。"""


class InvalidText(Exception):
    """数据库拒绝了文字里的某个字符（SQLSTATE 22021、22P05，例如 NUL）（QA EA-QA-23）。

    入口和写库前都已经去掉 NUL，正常不会走到这里；万一还有，返回 422、不可重试，
    而不是可重试的 500——重试同样的内容永远不会成功，手机队列会一直重试到内容过期丢失。
    """


class NotFound(Exception):
    """资源不存在、不属于当前团队或对当前用户不可见，三种情况对外保持一致（404）。

    ``code`` 默认 ``NOT_FOUND``；邀请链接无效时为 ``INVITE_INVALID``（过期、撤销、乱写不区分），
    前端据此显示“这个邀请链接用不了”页面。
    """

    def __init__(self, code: str = "NOT_FOUND"):
        super().__init__(code)
        self.code = code


class Conflict(Exception):
    """过时版本、幂等标识冲突或团队状态已变化，不能静默覆盖已有数据（409）。"""

    def __init__(
        self,
        message: str = "数据已变化，请重新加载后核对。",
        code: str = "CONFLICT",
        details: dict | None = None,
    ):
        super().__init__(message)
        self.code = code
        # 给前端显示用的附加字段（例如切换团队被拒时的目标团队名）；不放内部标识或原始输入。
        self.details = details


class Unavailable(Exception):
    """依赖的外部服务这次没有给出结果（503），没有改动任何数据。

    ``retryable`` 为 False 表示再试也没用（例如服务器没配置模型）。
    """

    def __init__(self, code: str, message: str, *, retryable: bool = True):
        super().__init__(message)
        self.code, self.retryable = code, retryable


class Forbidden(Exception):
    """资源可见但当前成员无权执行该操作（403）。

    与 NotFound 的区别：跨团队或不存在的 ID 一律 404，不泄露存在性；
    同一团队内“看得到但不能改”（例如成员确认别人的草稿）才返回 403。
    """

    def __init__(self, code: str, message: str = "你没有权限执行此操作。"):
        super().__init__(message)
        self.code = code


# 切换团队被拒的两种原因（ADR 0014 第 8 节）。文案与 docs/ux/states.md 第 8 节逐字一致
# （PR #17 合并后的最终措辞）：以“还不能加入“X”。”开头，X 是目标团队名（响应里同时放在
# error.details.team_name）。
# 服务层在调用 accept_invite_commit 之前先判出这两种情况；数据库函数报同样的错误只是第二道防线，
# 那时拿不到团队名，用“这个团队”代替。
TEAM_SWITCH_MESSAGES = {
    "HAS_OTHER_MEMBERS": "你所在的团队还有其他成员，需要原团队管理员先把你移除。",
    # 只有随手记或录音、没有客户也会被拒（messages 也算业务数据），所以写“客户资料或记录”。
    "HAS_CUSTOMER_DATA": "你现在的团队里还有客户资料或记录。一个账号只能在一个团队里。"
    "要加入新团队：先在原团队导出 Excel 留底，"
    "再删除这些客户和记录。只导出不会让你通过。",
}


def team_switch_message(reason: str, team_name: str | None) -> str:
    """切换团队被拒的完整文案：“还不能加入“<团队名>”。” + 原因说明（同 states.md 第 8 节）。"""
    prefix = f"还不能加入“{team_name}”。" if team_name else "还不能加入这个团队。"
    return prefix + TEAM_SWITCH_MESSAGES.get(reason, "")

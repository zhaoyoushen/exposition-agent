"""提交回执的种类（EA-22，ADR 0014 第 7 节）。

回执表 ``app.sync_receipts`` 记录“某个人用某个前端生成的 ID 提交的操作已经落库”。
数据库只检查 ``kind`` 的格式（小写字母和下划线、1–32 个字符，迁移 tb0006），
允许哪些值只在这里维护，单元测试断言每个值都满足数据库的格式。

新增种类：在这里加一个成员即可，不需要迁移；值一旦写进数据库就不要改名
（旧回执仍按旧值比较，改名会让重放误报 409）。

.NET 类比：``StrEnum`` 类似 ``enum`` 加 ``[EnumMember(Value = "...")]``，
但成员本身就是 ``str``，可以直接作为 SQL 绑定参数，不需要转换器。
"""

from __future__ import annotations

import re
from enum import StrEnum

# 与迁移 tb0006 的 CHECK 约束保持一致（迁移不能导入应用代码，所以两处各写一份，单元测试核对）。
KIND_FORMAT = re.compile(r"[a-z_]{1,32}")


class ReceiptKind(StrEnum):
    """一次提交是哪种操作。重放时种类不一致返回 409（同一个 ID 不能用于两种操作）。"""

    MESSAGE = "message"  # 提交记录：client_message_id
    LEAD = "lead"  # 新建客户：client_lead_id
    EXHIBITION = "exhibition"  # 新建展会：前端生成的展会 id
    EXHIBITION_UPDATE = "exhibition_update"  # 修改展会：request_id
    DRAFT_EDIT = "draft_edit"  # 编辑草稿：request_id
    DRAFT_CONFIRM = "draft_confirm"  # 确认草稿：request_id
    PROCESS = "process"  # AI 整理：attempt_id
    LEAD_SPLIT = "lead_split"  # 拆分多位客户的记录（EA-12）：request_id
    REVIEW_SUBMIT = "review_submit"  # 提交核对后的文字（EA-07）：request_id
    TEAM_UPDATE = "team_update"  # 保存团队设置（公司背景与术语页，EA-20）：request_id

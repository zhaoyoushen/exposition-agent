"""数据库写入前的第二道 NUL 清洗（QA EA-QA-23）。

请求入口已经去掉了用户输入里的 NUL（``presentation/nul_filter.py``）；这里管服务器自己产生、
再写进数据库的文字（模型输出、摘要、错误说明等），以及以后可能新增、不经过 HTTP 的写入路径。

做法：SQLAlchemy 引擎的 ``before_cursor_execute`` 事件，在每条语句执行前把字符串参数里的 U+0000
去掉。所有经过应用引擎的语句都会经过这里，不依赖每个仓储记得清洗。

局限：已经被 ``json.dumps`` 编码成 JSON 文本的参数里，NUL 是 ``\\u0000`` 转义，不是 NUL 字符，这里
不改（分不清是转义还是用户写的反斜杠文字）。所以写 JSON 列的地方在编码前先 ``strip_nul``
（leads 仓储的 ``json_text``）。两处都漏掉时，数据库报的数据错误会被映射成 422（``db_errors``）。
"""

from __future__ import annotations

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncEngine

from app.shared.domain.text import strip_nul


def install_text_guard(engine: AsyncEngine) -> None:
    """给引擎装上参数清洗；对同一个引擎只调用一次。"""

    @event.listens_for(engine.sync_engine, "before_cursor_execute", retval=True)
    def strip_nul_parameters(conn, cursor, statement, parameters, context, executemany):
        return statement, strip_nul(parameters)

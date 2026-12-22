"""展会线索助手 API；此包只包含后端代码。

任何 ``app.*`` 模块（API、迁移、清理脚本）被导入时都会先执行本文件。
在这里、LangChain 被导入之前强制关闭 LangSmith 追踪，见 ``tracing_guard`` 模块说明。
"""

from app.shared.infrastructure.tracing_guard import disable_tracing_at_import

disable_tracing_at_import()

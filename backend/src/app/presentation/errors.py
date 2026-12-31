"""将 HTTP/输入异常统一为前端可识别的结构，不把原始输入或堆栈返回浏览器。"""

import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as PoolTimeoutError
from starlette.exceptions import HTTPException

from app.modules.capture.application.card_recognition import MAX_CARD_IMAGE_BYTES, CardImageTooLarge
from app.modules.capture.application.contracts import InspectionUnavailable
from app.presentation.rate_limit import RateLimited
from app.shared.domain.errors import (
    Conflict,
    Forbidden,
    InvalidInput,
    InvalidText,
    NotFound,
    Unavailable,
)
from app.shared.infrastructure.db_availability import (
    POOL_TIMEOUT_LOG_NAME,
    DatabaseUnreachable,
    lost_connection,
    statement_timed_out,
)
from app.shared.infrastructure.db_errors import translate_db_error
from app.shared.infrastructure.role_check import DatabaseNotServable, describe_for_log

logger = logging.getLogger("uvicorn.error")


def error_response(
    request: Request,
    *,
    status_code: int,
    code: str,
    message: str,
    retryable: bool = False,
    headers: dict[str, str] | None = None,
    details: dict | None = None,
) -> JSONResponse:
    """构造统一错误信封；request_id 用于把页面问题关联到服务日志。

    ``details`` 只在领域异常带了给界面显示的附加字段时出现（例如切换团队被拒时的 ``team_name``）。
    """
    error: dict = {"code": code, "message": message, "retryable": retryable}
    if details:
        error["details"] = details
    return JSONResponse(
        status_code=status_code,
        content={"error": error, "request_id": request.state.request_id},
        headers=headers,
    )


def invalid_text(request: Request) -> JSONResponse:
    """数据库不接受的文字（QA EA-QA-23）：明确的拒绝，不可重试。"""
    return error_response(
        request,
        status_code=422,
        code="INVALID_TEXT",
        message="内容里有无法保存的特殊字符，请删掉后再试。",
    )


def not_servable_response(request: Request, exc: DatabaseNotServable) -> JSONResponse:
    """数据库连得上但不能提供服务时的 503；业务接口和 ``/ready`` 共用，两处的说法一致。

    - 结构版本不对：说明具体原因，例如“数据库修订号为 tb0012，程序需要 tb0013”（只有修订号，
      不含连接信息）。部署的人靠它判断是“还没迁移”还是“程序版本旧了”，所以 ``/ready`` 也带；
    - 运行角色不安全：只有通用的那一句。命中的属性和角色名只写进日志，不告诉浏览器。

    只构造响应，不写日志：两处的日志行不同（``database_not_servable`` 带 request_id，
    ``readiness_failed`` 不带），由调用方各自写。
    """
    reason = getattr(exc, "reason_zh", None)
    return error_response(
        request,
        status_code=503,
        code="SERVICE_UNAVAILABLE",
        message=f"数据库结构与程序版本不一致：{reason}。"
        if reason
        else "认证或数据库服务尚未就绪，请稍后重试。",
        retryable=True,
    )


def register_error_handlers(app: FastAPI) -> None:
    """在应用装配时注册处理器，避免每条路由复制 try/except。"""

    @app.exception_handler(InspectionUnavailable)
    async def handle_inspection_error(request: Request, exc: InspectionUnavailable) -> JSONResponse:
        return error_response(
            request,
            status_code=503,
            code="AUDIO_INSPECTION_UNAVAILABLE",
            message="录音校验暂时不可用或超时，请保留原文件后重试。",
            retryable=True,
        )

    @app.exception_handler(CardImageTooLarge)
    async def handle_card_too_large(request: Request, exc: CardImageTooLarge) -> JSONResponse:
        # 单独的错误码：通用的 413 说的是录音，名片照片的上限不同（EA-09）。
        return error_response(
            request,
            status_code=413,
            code="CARD_IMAGE_TOO_LARGE",
            message=f"名片照片不能超过 {MAX_CARD_IMAGE_BYTES // 1024 // 1024} MB。",
        )

    @app.exception_handler(Conflict)
    async def handle_conflict(request: Request, exc: Conflict) -> JSONResponse:
        # RETRY（死锁/串行化失败的安全网）和 TEAM_CHANGED 可直接重试；后者客户端应先重新获取 /me。
        return error_response(
            request,
            status_code=409,
            code=exc.code,
            message=str(exc),
            retryable=exc.code in ("RETRY", "TEAM_CHANGED"),
            details=exc.details,
        )

    @app.exception_handler(Unavailable)
    async def handle_unavailable(request: Request, exc: Unavailable) -> JSONResponse:
        return error_response(
            request,
            status_code=503,
            code=exc.code,
            message=str(exc),
            retryable=exc.retryable,
        )

    @app.exception_handler(RateLimited)
    async def handle_rate_limited(request: Request, exc: RateLimited) -> JSONResponse:
        # 文案是占位，等 Designer 定稿。
        return error_response(
            request,
            status_code=429,
            code="RATE_LIMITED",
            message="操作太频繁，请稍后再试。",
            retryable=True,
            headers={"Retry-After": str(exc.retry_after)},
        )

    @app.exception_handler(DatabaseNotServable)
    async def handle_unsafe_role(request: Request, exc: DatabaseNotServable) -> JSONResponse:
        # 连接建立时发现运行角色能绕过 RLS，或库结构不是期望的迁移版本：拒绝服务，
        # 不执行任何业务语句（ADR 0014 第 1 节）。结构版本不对时说明具体原因（不含连接信息）。
        # 原因和角色名只进日志（用 request_id 对上请求那一行），响应里不说角色。
        logger.error(
            "database_not_servable request_id=%s %s",
            request.state.request_id,
            describe_for_log(exc),
        )
        return not_servable_response(request, exc)

    def database_unreachable(
        request: Request, exc: BaseException, *, log_name: str | None = None
    ) -> JSONResponse:
        """连不上数据库或等它超时：503、可重试，和“尚未就绪”同一个错误码。

        建连失败、等连接池超时都是什么都没写。连接断在事务中间、语句超时时 PostgreSQL 回滚没提交的
        事务；恰好断在（或卡在）提交那一刻则结果不确定，客户端带原来的操作标识重试，由幂等保证
        不重复（ADR 0002）。
        """
        logger.error(
            "database_unreachable request_id=%s exception_type=%s",
            request.state.request_id,
            log_name or type(getattr(exc, "orig", None) or exc.__cause__ or exc).__name__,
        )
        return error_response(
            request,
            status_code=503,
            code="SERVICE_UNAVAILABLE",
            message="认证或数据库服务尚未就绪，请稍后重试。",
            retryable=True,
        )

    @app.exception_handler(DatabaseUnreachable)
    async def handle_unreachable(request: Request, exc: DatabaseUnreachable) -> JSONResponse:
        return database_unreachable(request, exc)

    @app.exception_handler(PoolTimeoutError)
    async def handle_pool_timeout(request: Request, exc: PoolTimeoutError) -> JSONResponse:
        # API 自己的连接池排满：全部连接都被占着，这个请求等了 pool_timeout 也没等到空位。
        # 只可能来自连接池（sqlalchemy.exc.TimeoutError 不是内置的 TimeoutError）；
        # 这时请求还没碰数据库。
        return database_unreachable(request, exc, log_name=POOL_TIMEOUT_LOG_NAME)

    @app.exception_handler(Forbidden)
    async def handle_forbidden(request: Request, exc: Forbidden) -> JSONResponse:
        # 同一团队内“看得到但不能改”；跨团队或不存在的 ID 走 NotFound（404）。
        return error_response(request, status_code=403, code=exc.code, message=str(exc))

    @app.exception_handler(HTTPException)
    async def handle_http_error(request: Request, exc: HTTPException) -> JSONResponse:
        messages = {
            401: ("UNAUTHORIZED", "登录状态已失效，请重新登录。"),
            403: ("FORBIDDEN", "无法访问此资源。"),
            404: ("NOT_FOUND", "请求的资源不存在。"),
            405: ("METHOD_NOT_ALLOWED", "此接口不支持该请求方式。"),
            413: ("AUDIO_TOO_LARGE", "录音不能超过 10 MB。"),
            503: ("SERVICE_UNAVAILABLE", "认证或数据库服务尚未就绪，请稍后重试。"),
        }
        code, message = messages.get(exc.status_code, ("HTTP_ERROR", "请求未能完成。"))
        return error_response(
            request,
            status_code=exc.status_code,
            code=code,
            message=message,
            retryable=exc.status_code >= 500,
            headers=exc.headers,
        )

    @app.exception_handler(RequestValidationError)
    async def handle_validation_error(
        request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        # 不原样返回 exc.errors()，其中可能包含未来的客户输入或密码。
        return error_response(
            request, status_code=422, code="VALIDATION_ERROR", message="请求格式不正确。"
        )

    @app.exception_handler(InvalidText)
    async def handle_invalid_text(request: Request, exc: InvalidText) -> JSONResponse:
        return invalid_text(request)

    @app.exception_handler(DBAPIError)
    async def handle_database_error(request: Request, exc: DBAPIError) -> JSONResponse:
        # 安全网：没经过 translate_db_error 的数据库错误。
        # 无法保存的字符（22021、22P05）→ 422、不可重试；
        # 连接断了或数据库不接受连接、语句超过 statement_timeout 被取消 → 503
        # （见 db_availability.lost_connection、statement_timed_out）；
        # 其他（服务器内部错误等）仍按 500、可重试处理（日志只记异常类型）。
        if isinstance(translate_db_error(exc), InvalidText):
            return invalid_text(request)
        if lost_connection(exc):
            return database_unreachable(request, exc)
        if statement_timed_out(exc):
            # SQLAlchemy 的 asyncpg 适配器把这个错误包成通用的 ``Error``；驱动自己的异常
            # （QueryCanceledError）在 __cause__ 里，日志写它，值班的人才看得出是语句超时。
            driver_error = exc.orig.__cause__ or exc.orig
            return database_unreachable(request, exc, log_name=type(driver_error).__name__)
        logger.error("database_error exception_type=%s", type(exc).__name__)
        return error_response(
            request,
            status_code=500,
            code="INTERNAL_ERROR",
            message="服务暂时遇到问题，请稍后重试。",
            retryable=True,
        )

    @app.exception_handler(InvalidInput)
    async def handle_invalid_input(request: Request, exc: InvalidInput) -> JSONResponse:
        return error_response(request, status_code=422, code="INVALID_INPUT", message=str(exc))

    @app.exception_handler(NotFound)
    async def handle_not_found(request: Request, exc: NotFound) -> JSONResponse:
        # 邀请无效时不区分过期、撤销还是乱写（ADR 0014 第 8 节），也不带团队名。
        if exc.code == "INVITE_INVALID":
            return error_response(
                request,
                status_code=404,
                code="INVITE_INVALID",
                message="这个邀请链接用不了。它可能已经过期，或者管理员生成了新链接。",
            )
        return error_response(
            request, status_code=404, code="NOT_FOUND", message="请求的资源不存在。"
        )

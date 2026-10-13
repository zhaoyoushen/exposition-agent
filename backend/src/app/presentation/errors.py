"""将 HTTP/输入异常统一为前端可识别的结构，不把原始输入或堆栈返回浏览器。"""

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException

from app.modules.capture.application.contracts import InspectionUnavailable, StorageUnavailable
from app.modules.leads.domain.entities import Conflict
from app.shared.domain.errors import InvalidInput, NotFound


def error_response(
    request: Request,
    *,
    status_code: int,
    code: str,
    message: str,
    retryable: bool = False,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    """构造统一错误信封；request_id 用于把页面问题关联到服务日志。"""
    return JSONResponse(
        status_code=status_code,
        content={
            "error": {"code": code, "message": message, "retryable": retryable},
            "request_id": request.state.request_id,
        },
        headers=headers,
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

    @app.exception_handler(StorageUnavailable)
    async def handle_storage_error(request: Request, exc: StorageUnavailable) -> JSONResponse:
        return error_response(
            request,
            status_code=503,
            code="STORAGE_UNAVAILABLE",
            message="音频存储尚未配置或暂时不可用，录音未确认保存，请保留原文件后重试。",
            retryable=True,
        )

    @app.exception_handler(Conflict)
    async def handle_conflict(request: Request, exc: Conflict) -> JSONResponse:
        return error_response(request, status_code=409, code="CONFLICT", message=str(exc))

    @app.exception_handler(HTTPException)
    async def handle_http_error(request: Request, exc: HTTPException) -> JSONResponse:
        messages = {
            401: ("UNAUTHORIZED", "登录状态已失效，请重新登录。"),
            403: ("FORBIDDEN", "无法访问此资源。"),
            404: ("NOT_FOUND", "请求的资源不存在。"),
            405: ("METHOD_NOT_ALLOWED", "此接口不支持该请求方式。"),
            410: ("GONE", "旧录音存储接口已关闭，请刷新网页后重试。"),
            413: ("IMAGE_TOO_LARGE", "上传文件超过允许的大小。") if exc.detail == "IMAGE_TOO_LARGE" else ("AUDIO_TOO_LARGE", "录音不能超过 10 MB。"),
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

    @app.exception_handler(InvalidInput)
    async def handle_invalid_input(request: Request, exc: InvalidInput) -> JSONResponse:
        return error_response(request, status_code=422, code="INVALID_INPUT", message=str(exc))

    @app.exception_handler(NotFound)
    async def handle_not_found(request: Request, exc: NotFound) -> JSONResponse:
        return error_response(
            request, status_code=404, code="NOT_FOUND", message="请求的资源不存在。"
        )

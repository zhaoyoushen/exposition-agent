"""FastAPI 装配入口，可从这里开始阅读第一条请求。

对应 .NET 的 Program.cs：创建应用、装配中间件、注册 HTTP 路由。
健康接口没有业务规则，M0 不为它创建空的领域层和仓储接口。
"""

import logging
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from time import perf_counter
from uuid import uuid4

import httpx
from fastapi import FastAPI, Request, Response
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.modules.capture.infrastructure.dashscope_ocr import DashScopeOCR
from app.modules.capture.infrastructure.inspector import ProcessAudioInspector
from app.modules.capture.infrastructure.storage import SupabaseAudioStorage
from app.modules.capture.infrastructure.transcriber_factory import create_transcriber
from app.modules.capture.presentation.router import router as audio_router
from app.modules.exhibitions.presentation.router import router as workspace_router
from app.modules.identity.infrastructure.auth import SupabaseTokenVerifier
from app.modules.leads.infrastructure.model_factory import create_models
from app.modules.leads.presentation.company_research_router import router as company_research_router
from app.modules.leads.presentation.router import router as leads_router
from app.presentation.errors import error_response, register_error_handlers
from app.presentation.health import router as health_router
from app.shared.infrastructure.config import Settings

logger = logging.getLogger("uvicorn.error")


def create_app(settings: Settings | None = None) -> FastAPI:
    """每次创建独立应用实例，测试可以注入配置，不依赖进程全局状态。"""
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        # 每个进程共享连接池；每个请求独立 session。关闭时释放连接和 HTTP 客户端。
        engine = (
            create_async_engine(
                settings.database_url.get_secret_value(), pool_pre_ping=True, hide_parameters=True
            )
            if settings.database_url.get_secret_value()
            else None
        )
        application.state.session_factory = (
            async_sessionmaker(engine, expire_on_commit=False) if engine else None
        )
        async with httpx.AsyncClient(timeout=10) as client:
            application.state.http_client = client
            application.state.transcriber = create_transcriber(settings, client)
            application.state.image_recognizer = DashScopeOCR(
                client, settings.dashscope_api_key.get_secret_value()
            )
            application.state.audio_storage = SupabaseAudioStorage(
                client, settings.supabase_url, settings.supabase_storage_key.get_secret_value()
            )
            application.state.verifier = SupabaseTokenVerifier(
                client, settings.supabase_url, settings.supabase_publishable_key.get_secret_value()
            )
            try:
                yield
            finally:
                if engine:
                    await engine.dispose()

    application = FastAPI(
        title=settings.app_name,
        version="0.1.0",
        lifespan=lifespan,
        docs_url="/docs" if settings.app_env != "production" else None,
        redoc_url=None,
        openapi_url="/openapi.json" if settings.app_env != "production" else None,
    )
    application.state.settings = settings
    application.state.audio_inspector = ProcessAudioInspector()
    application.state.extractor, application.state.summarizer = create_models(settings)

    @application.middleware("http")
    async def trace_request(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        # 服务端生成 ID，不直接信任调用方提供的任意日志内容。
        request.state.request_id = str(uuid4())
        started = perf_counter()
        try:
            response = await call_next(request)
        except Exception as exc:
            # 异常文本及 traceback 可能包含供应商响应、SQL 或客户原文。
            # 默认只记异常类型；通过 request_id 关联请求，不序列化异常对象。
            logger.error(
                "unhandled_error request_id=%s exception_type=%s",
                request.state.request_id,
                type(exc).__name__,
            )
            response = error_response(
                request,
                status_code=500,
                code="INTERNAL_ERROR",
                message="服务暂时遇到问题，请稍后重试。",
                retryable=True,
            )
        response.headers["X-Request-ID"] = request.state.request_id
        response.headers["Cache-Control"] = "no-store"
        logger.info(
            "request_id=%s method=%s route=%s status=%s duration_ms=%.1f",
            request.state.request_id,
            request.method,
            getattr(request.scope.get("route"), "path", "unmatched"),
            response.status_code,
            (perf_counter() - started) * 1000,
        )
        return response

    register_error_handlers(application)
    application.include_router(health_router)
    application.include_router(workspace_router)
    application.include_router(leads_router)
    application.include_router(company_research_router)
    application.include_router(audio_router)
    return application


app = create_app()

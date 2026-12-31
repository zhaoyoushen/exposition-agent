"""FastAPI 装配入口，可从这里开始阅读第一条请求。

对应 .NET 的 Program.cs：创建应用、装配中间件、注册 HTTP 路由。
健康接口没有业务规则，M0 不为它创建空的领域层和仓储接口。
"""

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import asynccontextmanager
from time import perf_counter
from uuid import UUID, uuid4

from fastapi import FastAPI, Request, Response
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncEngine, async_sessionmaker

from app.modules.capture.application.card_recognition import MAX_CONCURRENT_RECOGNITIONS
from app.modules.capture.infrastructure.card_recognizer import create_card_recognizer
from app.modules.capture.infrastructure.inspector import ProcessAudioInspector
from app.modules.capture.infrastructure.transcriber_factory import create_transcriber
from app.modules.capture.presentation.router import router as audio_router
from app.modules.exhibitions.presentation.router import router as workspace_router
from app.modules.identity.infrastructure.auth import SupabaseTokenVerifier
from app.modules.identity.presentation.router import router as team_router
from app.modules.leads.application.followup_email import MAX_CONCURRENT
from app.modules.leads.application.service import LeadService
from app.modules.leads.domain.capture_time import capture_max_future
from app.modules.leads.infrastructure.executor import ProcessingExecutor
from app.modules.leads.infrastructure.model_factory import create_email_writer, create_models
from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork
from app.modules.leads.presentation.router import router as leads_router
from app.presentation.body_limit import BodyLimitMiddleware
from app.presentation.errors import error_response, register_error_handlers
from app.presentation.health import router as health_router
from app.presentation.nul_filter import NulFilterMiddleware
from app.presentation.rate_limit import RateLimiter
from app.shared.infrastructure.config import Settings, enforce_startup_policies
from app.shared.infrastructure.db_availability import (
    DatabaseTimeouts,
    DatabaseUnreachable,
    create_runtime_engine,
)
from app.shared.infrastructure.outbound import OutboundHttp, Purpose
from app.shared.infrastructure.role_check import assert_runtime_role, install_role_guard
from app.shared.infrastructure.text_guard import install_text_guard
from app.shared.infrastructure.tracing_guard import enforce_tracing_policy

logger = logging.getLogger("uvicorn.error")


async def check_database_role(engine: AsyncEngine) -> None:
    """启动自检：运行角色能绕过 RLS 或库 revision 不是期望的 head 时拒绝启动。

    数据库暂时连不上时只记日志并继续启动：/ready 会返回 503，恢复后自动就绪；
    但一旦连上并发现角色不安全，就直接失败，不带病提供服务。启动之后新建的每个连接
    还会由 install_role_guard 再检查一次（不安全时业务接口返回 503）。
    """
    try:
        async with engine.connect() as connection:
            await assert_runtime_role(connection)
    except (SQLAlchemyError, DatabaseUnreachable, OSError) as exc:
        logger.warning(
            "database_role_check_skipped exception_type=%s",
            type(exc.__cause__ or exc).__name__,
        )


def create_app(
    settings: Settings | None = None, *, database_timeouts: DatabaseTimeouts | None = None
) -> FastAPI:
    """每次创建独立应用实例，测试可以注入配置，不依赖进程全局状态。

    ``database_timeouts`` 只给测试用（把语句上限调短）；不传就是 ``DatabaseTimeouts`` 的默认值，
    也就是生产用的值。
    """
    settings = settings or Settings()
    # 先于模型装配：生产环境配置了追踪开关就拒绝启动，其他环境强制关闭后继续。
    enforce_tracing_policy(settings.app_env)
    enforce_startup_policies(settings)
    if settings.capture_max_future_days:
        logger.warning(
            "capture_max_future_days=%s (test only: future capture times are accepted)",
            settings.capture_max_future_days,
        )

    outbound = OutboundHttp(settings.provider_http_proxy)

    @asynccontextmanager
    async def lifespan(application: FastAPI):
        outbound.log_policy()
        # 每个进程共享连接池；每个请求独立 session。关闭时释放连接和 HTTP 客户端。
        # 建连、等连接池、单条语句都有上限；连不上或超时抛 DatabaseUnreachable，
        # 业务接口返回 503 而不是 500（db_availability）。迁移不用这个引擎，不受这些上限影响。
        engine = (
            create_runtime_engine(settings.database_url.get_secret_value(), database_timeouts)
            if settings.database_url.get_secret_value()
            else None
        )
        if engine is not None:
            install_role_guard(engine)
            # 写库前去掉字符串参数里的 NUL（QA EA-QA-23，第二道；第一道是 NulFilterMiddleware）。
            install_text_guard(engine)
            await check_database_role(engine)
        application.state.session_factory = (
            async_sessionmaker(engine, expire_on_commit=False) if engine else None
        )

        async def run_processing(run_id: UUID, user_id: UUID) -> None:
            # 每个任务用执行人自己的短事务；模型从 app.state 读取，测试替换后立即生效。
            await LeadService(
                SqlLeadUnitOfWork(
                    application.state.session_factory,
                    user_id,
                    max_future=capture_max_future(settings),
                ),
                application.state.extractor,
                application.state.summarizer,
                application.state.processing,
            ).execute(run_id)

        # 后台整理执行器（EA-05，ADR 0017）：只活在这个进程里，关闭时取消任务、不写数据库。
        application.state.processing = ProcessingExecutor(
            run_processing, concurrency=settings.processing_concurrency
        )
        # 核对用户令牌和转写必须是两个客户端：前者永远不走代理，后者可以按设置走（EA-SEC-07）。
        async with (
            outbound.async_client(Purpose.AUTH, timeout=10) as auth_client,
            outbound.async_client(Purpose.PROVIDER, timeout=10) as transcription_client,
        ):
            application.state.transcriber = create_transcriber(settings, transcription_client)
            application.state.verifier = SupabaseTokenVerifier(
                auth_client,
                settings.supabase_url,
                settings.supabase_publishable_key.get_secret_value(),
            )
            try:
                yield
            finally:
                await application.state.processing.close()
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
    # 按账号的调用次数，只在本进程内存里（条件见 presentation/rate_limit.py）。
    application.state.rate_limiter = RateLimiter()
    application.state.audio_inspector = ProcessAudioInspector()
    # 名片识别（EA-09）：默认关闭；测试直接替换 state 里的识别器。
    application.state.card_provider = settings.card_recognizer
    application.state.card_recognizer = create_card_recognizer(
        application.state.card_provider, settings.app_env, settings.card_stub_file
    )
    application.state.card_slots = asyncio.Semaphore(MAX_CONCURRENT_RECOGNITIONS)
    application.state.extractor, application.state.summarizer = create_models(settings, outbound)
    # 跟进邮件（EA-10）：单独的写信对象和进程级名额，和后台整理的并发数互不影响。
    application.state.email_writer = create_email_writer(settings, outbound)
    application.state.email_slots = asyncio.Semaphore(MAX_CONCURRENT)

    @application.middleware("http")
    async def trace_request(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        # 服务端生成 ID，不直接信任调用方提供的任意日志内容。
        request.state.request_id = str(uuid4())
        started = perf_counter()
        try:
            if getattr(request.state, "body_too_large", False):
                # BodyLimitMiddleware 的标记。不能用 HTTPException(413)：那是录音专用的说法。
                # 文案是占位，等 Designer 定稿。
                response = error_response(
                    request,
                    status_code=413,
                    code="REQUEST_TOO_LARGE",
                    message="提交的内容太大，无法处理。",
                )
            else:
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

    # 请求入口去掉 NUL（U+0000）：查询参数、JSON 请求体、表单（QA EA-QA-23）。
    application.add_middleware(NulFilterMiddleware)
    # 后加的在外层：请求体上限要在 NUL 过滤器读请求体之前生效。
    application.add_middleware(BodyLimitMiddleware)
    register_error_handlers(application)
    application.include_router(health_router)
    application.include_router(team_router)
    application.include_router(workspace_router)
    application.include_router(leads_router)
    application.include_router(audio_router)
    return application


app = create_app()

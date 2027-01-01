"""删除一个用户的运维脚本（EA-CLOUD-05，ADR 0014“删除用户”）。在维护环境里手工运行。

用法（三种模式，一次只处理一个账号）::

    python delete-user.py --user-id <用户编号> --email <邮箱>             # 只预览，什么都不改
    python delete-user.py --user-id <用户编号> --email <邮箱> --execute   # 执行；会要求再输入邮箱
    python delete-user.py --user-id <用户编号> --email <邮箱> --verify    # 只核对，什么都不改

三个环境变量，只从环境读，不接受命令行参数，也不读 ``.env`` 文件，任何输出里都不出现它们的值：

- ``MIGRATION_DATABASE_URL``：迁移用的数据库连接（``postgresql+psycopg://…``，必须写明端口）；
- ``SUPABASE_URL``：Supabase 项目地址 ``https://<项目编号>.supabase.co``（本机测试栈可以用
  ``http://127.0.0.1:<端口>``）；
- ``SUPABASE_SERVICE_ROLE_KEY``：Supabase 的管理密钥。API 进程不配置这个变量。

做什么（ADR 0014“删除用户”的流程）：

1. **认人**：必须同时给用户编号和邮箱。同一个编号在数据库（``auth.users``）和认证服务管理接口
   两边查到的邮箱和建立时间必须一致，并且邮箱等于给出的邮箱；两边对不上说明数据库和认证服务不是
   同一个项目。连接之前还要核对两个地址里的项目编号相同（见 ``check_same_project``）：另一个项目
   可能是这个库的副本，里面有编号和邮箱都相同的人，只比邮箱拦不住。
   账号已经软删除时邮箱已被认证服务换成哈希，这时按同一算法核对哈希（``obfuscated_email``）。
2. **预览**（默认）：账号建立时间、最近登录、所在团队和角色、团队在职人数、要转交几条随手记给谁、
   会不会删团队。不显示客户内容。
3. **数据库部分，一个事务**（``--execute``，再输入一遍邮箱之后）：
   - 先锁团队行（``FOR NO KEY UPDATE``），再锁这个团队全部成员行（``FOR UPDATE``），然后才判断
     “还有没有别的在职管理员、别的在职成员”。顺序和应用里成员关系变更相同（团队行 → 成员行），
     所以不会和应用的事务互相死锁；锁住成员行之后，改角色、移除、接受邀请和这些人的上传都要等本事务。
   - 他是唯一的在职管理员、团队里还有别的在职成员：拒绝，什么都不改。
   - 他是团队唯一的在职成员：删除整个团队（外键级联删掉团队的全部数据）；要求再输入团队名。
   - 其他情况按“移除成员”处理：调用应用自己的 ``app.remove_member``（以接收随手记的那位管理员的
     身份），再调用应用自己的 ``SqlTeamData.transfer_open_notes`` 把没分配的随手记转给团队里
     最早加入的在职管理员。两步都复用应用代码，脚本不另写一份 SQL。
   - 删除他的个人资料、偏好和上传回执。客户和记录留给团队。
4. **认证服务**：事务提交之后，调用管理接口软删除账号（``should_soft_delete``）。
5. **核对**并输出摘要（只含用户编号、时间和各项条数）。``--verify`` 可以单独再跑这一步。

可以重跑：每一步都按当前状态判断。数据库部分已提交、账号那一步失败时，重跑只补账号那一步；
已经删完的账号再跑一次，不开事务、不调删除接口，只核对。

数据库不回应时不会一直等（EA-CLOUD-07）：每一步都有上限（见 ``begin_step``），超过就停下，写明停在
哪一步、改了没有，退出码 1。提交之前超时或按 Ctrl+C，事务不会提交，什么都没改；正好在等提交的结果时
停下，结果不确定，会照实说。两种情况都可以原样再运行一次；数据库可能还留着这次的锁时，提示里写明先等几秒。

失败语义和退出码：0 成功（预览完成、删除并核对通过、单独核对通过）；1 没有做完或核对没有通过
（例如连不上、数据库超时、按了 Ctrl+C、密码或密钥不被接受、账号那一步失败，重跑即可）；2 参数或
环境变量不对，不用连接就能判断，还没有连接任何地方；3 拒绝（编号和邮箱对不上、唯一管理员、确认输入
不一致等），拒绝时什么都没改。

报错里没有秘密：环境变量不对时只写变量名；其他异常只打印类型（数据库错误再加五位 SQLSTATE），
从不打印异常的原文——驱动和 HTTP 库的原文里会带连接串、主机名或密码的片段。

为什么要求迁移角色能绕过 RLS：业务表是 FORCE ROW LEVEL SECURITY，策略只授予 ``app_runtime``。
迁移角色不是超级用户也没有 BYPASSRLS 时，它在业务表里一行都看不到，转交会“成功地”转 0 条。
所以脚本先查角色属性，不满足就拒绝。同时核对库的 revision 等于程序期望值：tb0014（已删除的
账号显示成“已删除的用户”）必须先上线。

对外请求（EA-SEC-07）：HTTP 客户端由 ``app.shared.infrastructure.outbound`` 构造，
``trust_env=False``，不读代理变量；用途是 ``AUTH``（到 Supabase Auth，永远不走代理）。
``backend/tests/test_outbound_guard.py`` 把本文件和 ``backend/src`` 一起检查。

和测试账号清理工具（``backend/tests/team_support.py`` 的 ``delete_test_users``）是两套代码：
清理工具只能连本机、会彻底删除账号；本脚本软删除一个真实账号，不导入清理工具的任何代码。

.NET 类比：相当于一个引用了应用程序集的控制台运维工具，复用应用的仓储方法。差别是 Python
没有编译期的程序集引用：脚本靠 ``sys.path``（仓库里是 ``backend/src``，镜像里是
``PYTHONPATH=/app/src``）在运行时找到 ``app`` 包。
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import logging
import os
import re
import signal
import sys
import unicodedata
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import NoReturn
from urllib.parse import urlsplit
from uuid import UUID

_CHECKOUT_SRC = Path(__file__).resolve().parents[1] / "backend" / "src"
if _CHECKOUT_SRC.is_dir():  # 在仓库里运行；镜像里没有这个目录，靠 PYTHONPATH=/app/src
    sys.path.insert(0, str(_CHECKOUT_SRC))

import httpx  # noqa: E402
import psycopg  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlalchemy.engine import URL, make_url  # noqa: E402
from sqlalchemy.exc import DBAPIError  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine  # noqa: E402
from sqlalchemy.pool import NullPool  # noqa: E402

from app.modules.identity.domain.actor import Actor  # noqa: E402
from app.modules.leads.infrastructure.team_data import SqlTeamData  # noqa: E402
from app.shared.infrastructure.outbound import OutboundHttp, Purpose  # noqa: E402
from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION  # noqa: E402

ENV_DATABASE = "MIGRATION_DATABASE_URL"
ENV_SUPABASE_URL = "SUPABASE_URL"
ENV_KEY = "SUPABASE_SERVICE_ROLE_KEY"
#: libpq 会用这些变量改写或补充连接串里已经写明的目标；设置了就拒绝运行。``PGOPTIONS`` 等于连接串里
#: 的 ``?options=``，原样发给服务器：能带 ``reference=<另一个项目>`` 或 ``session_replication_role``。
PG_REFUSED_ENV = ("PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE", "PGOPTIONS")
#: 只认字面的回环地址；``localhost`` 要经过名称解析，不算（和 ``scripts/local_stack.py`` 相同）。
LOOPBACK_HOSTS = ("127.0.0.1", "::1")
#: 连接串里允许的查询参数。别的一律拒绝：``host``、``service``、``options`` 等能把连接带到
#: 主机名以外的地方，那样项目编号就白核对了。
DATABASE_OPTIONS = {"sslmode", "sslrootcert", "connect_timeout", "application_name"}
#: 旧式 JWT 和新式 ``sb_secret_…`` 密钥都只由这些字符组成。
KEY_PATTERN = re.compile(r"[A-Za-z0-9._-]+")
API_HOST = re.compile(r"([a-z0-9]+)\.supabase\.co")
DIRECT_DATABASE_HOST = re.compile(r"db\.([a-z0-9]+)\.supabase\.co")
POOLER_HOST = re.compile(r"(?:[a-z0-9-]+\.)+pooler\.supabase\.com")
POOLER_USER = re.compile(r"[^.]+\.([a-z0-9]+)")
EMAIL_PATTERN = re.compile(r"^[^\s@,;*%?]+@[^\s@,;*%?]+$")
HTTP_TIMEOUT_SECONDS = 30.0  #: 一个认证请求从发出到收完回答的总时限

#: 数据库每一步的上限（秒）。没有总时长的上限：每次回应都晚 2 秒、但能用的连接，删完一个人要
#: 两分多钟。
#: 建立一条连接；连接串里的 ``connect_timeout`` 可以改，见 ``connect_limit``。比 API 的 5 秒宽：
#: 建连要来回好几次（TLS 协商、登录），每次回应都晚 2 秒时 5 秒不够。
CONNECT_SECONDS = 15
#: 一条普通语句，由 PostgreSQL 取消（``statement_timeout``）；和 API 的运行连接相同。
STATEMENT_SECONDS = 5
LOCK_SECONDS = 15  #: 等一个锁。别人的事务（例如上传）可能正常地占着几秒，所以比普通语句宽
#: 删除整个团队是一条语句，外键级联删掉团队的全部数据，时间比客户数增长得更快（三个外键没有索引），
#: 所以单独给上限。本机实测 1 万客户 21 秒、3 万客户 240 秒；600 秒约是后者的 2.5 倍。
TEAM_DELETE_SECONDS = 600
#: 事务开着却没有语句在执行：到时间由服务器断开、回滚、放开锁。防的是脚本已经放弃（或断网）而
#: 服务器不知道，团队一直锁着。必须比 LOCK_SECONDS 短，这样马上重跑也能等到锁。
IDLE_TRANSACTION_SECONDS = 10
#: 客户端比服务器多等的时间。正常情况下让服务器先取消；数据库不回应时靠客户端自己放弃。
CLIENT_MARGIN_SECONDS = 3
#: 按 Ctrl+C 时，请服务器取消正在执行的语句最多花多久。
CANCEL_SECONDS = 2
#: 超过上限时的 SQLSTATE：语句被取消、等锁超时、事务空闲太久。
TIMEOUT_STATES = {"57014", "55P03", "25P03"}

EXIT_OK, EXIT_INCOMPLETE, EXIT_USAGE, EXIT_REFUSED = 0, 1, 2, 3


class UsageError(Exception):
    """参数或环境变量不对（退出码 2）。还没有连接任何地方。"""


class Refused(Exception):
    """拒绝执行（退出码 3）。抛出时没有任何修改被提交。"""


class Incomplete(Exception):
    """没有做完（退出码 1）。信息里写明已经做了什么、重跑会做什么。"""


# ---------------------------------------------------------------- 配置和参数


@dataclass(frozen=True)
class Config:
    """三个环境变量。``repr`` 不带任何值，免得被日志或报错带出去。"""

    database_url: URL = field(repr=False)
    supabase_url: str = field(repr=False)
    service_key: str = field(repr=False)


def read_config(environ: dict[str, str]) -> Config:
    """只从环境变量读配置；缺失、格式不对或两个地址不是同一个项目时抛 ``UsageError``。

    这里不连接任何地方。信息里只有变量名和怎么改，没有值；解析时的任何异常都换成这样的信息，
    因为标准库和 SQLAlchemy 的原文会引用出错的那一段，那一段可能就是密码。
    """
    for name in PG_REFUSED_ENV:
        if environ.get(name):
            raise UsageError(
                f"环境变量 {name} 已设置，它会改变数据库连接的目标或会话设置；先取消它再运行。"
            )
    values = {
        name: environ.get(name, "").strip() for name in (ENV_DATABASE, ENV_SUPABASE_URL, ENV_KEY)
    }
    missing = [name for name, value in values.items() if not value]
    if missing:
        raise UsageError(
            f"缺少环境变量：{', '.join(missing)}（只从环境变量读，不接受命令行参数）。"
        )
    database = parse_database_url(values[ENV_DATABASE])
    site, api_host = parse_supabase_url(values[ENV_SUPABASE_URL])
    if not KEY_PATTERN.fullmatch(values[ENV_KEY]):
        raise UsageError(f"{ENV_KEY} 里有密钥不会有的字符（空格、引号、换行、全角字符等）。")
    check_same_project(database, api_host)
    return Config(database_url=database, supabase_url=site, service_key=values[ENV_KEY])


def parse_database_url(value: str) -> URL:
    """解析数据库连接串。必须是写明用户、主机和端口的 PostgreSQL 连接串。

    端口必须写明：没写时 libpq 会读 ``PGPORT``。密码里没转义的 ``@`` 会让一部分密码跑到主机名里；
    主机名不对的连接串在 ``check_same_project`` 被拒绝，不会拿它去做域名查询。
    """
    problem = UsageError(
        f"{ENV_DATABASE} 不对。要写成 postgresql+psycopg://用户:密码@主机:端口/数据库，端口必须写明；"
        "密码里的特殊字符（@ : / ? # % 等）要按百分号编码，例如 @ 写成 %40。"
    )
    try:
        url = make_url(value)
    except Exception:  # noqa: BLE001 - 原文会引用密码的片段，不能带出去
        raise problem from None
    if (
        url.get_backend_name() != "postgresql"
        or not url.username
        or not url.host
        or not url.port
        or not 1 <= url.port <= 65535
    ):
        raise problem
    if not set(url.query) <= DATABASE_OPTIONS:
        raise UsageError(
            f"{ENV_DATABASE} 问号后面只能有这些参数：{', '.join(sorted(DATABASE_OPTIONS))}。"
        )
    return url


def parse_supabase_url(value: str) -> tuple[str, str]:
    """解析 Supabase 项目地址，返回 ``(去掉末尾斜杠的地址, 主机名)``。"""
    problem = UsageError(
        f"{ENV_SUPABASE_URL} 必须是 https://<项目编号>.supabase.co，不带路径和凭证"
        "（只有本机的 127.0.0.1 或 [::1] 可以用 http）。"
    )
    # urlsplit 会悄悄去掉换行和制表符，所以先看原文。
    if not value.isascii() or not value.isprintable() or " " in value:
        raise problem
    try:
        site = urlsplit(value)
        host, _ = site.hostname, site.port  # 端口不合法时读 .port 才抛异常
    except ValueError:
        raise problem from None
    if (
        not host
        or not (site.scheme == "https" or (site.scheme == "http" and host in LOOPBACK_HOSTS))
        or "@" in site.netloc
        or "?" in value
        or "#" in value
        or site.path not in ("", "/")
    ):
        raise problem
    return value.rstrip("/"), host


def check_same_project(database: URL, api_host: str) -> None:
    """两个地址必须指向同一个 Supabase 项目，认不出来也拒绝。连接任何地方之前调用。

    为什么：数据库连到甲项目、认证服务连到乙项目，而乙是甲的副本时，同一个人在两边编号和邮箱都
    相同，后面的认人拦不住，会从甲删数据、从乙删账号。项目编号在地址里的位置：

    - ``SUPABASE_URL``：``https://<编号>.supabase.co``（自定义域名认不出来，要用原来的地址）；
    - 直连和专用连接池：主机 ``db.<编号>.supabase.co``；
    - 共享连接池：主机 ``*.pooler.supabase.com``，编号在用户名里（``postgres.<编号>``）。

    例外：两个地址都是本机回环地址（测试栈）时没有项目编号，不比；一个本机、一个远端仍然拒绝。
    """
    host = (database.host or "").lower()
    if host in LOOPBACK_HOSTS and api_host in LOOPBACK_HOSTS:
        return
    api = API_HOST.fullmatch(api_host)
    if POOLER_HOST.fullmatch(host):
        from_database = POOLER_USER.fullmatch(database.username or "")
    else:
        from_database = DIRECT_DATABASE_HOST.fullmatch(host)
    if api is None or from_database is None:
        raise UsageError(
            f"从 {ENV_DATABASE} 或 {ENV_SUPABASE_URL} 里认不出 Supabase 项目编号，没法确认它们是"
            "同一个项目。请用控制台给出的原始地址；密码里的特殊字符要按百分号编码。"
        )
    if api.group(1) != from_database.group(1):
        raise UsageError(f"{ENV_DATABASE} 和 {ENV_SUPABASE_URL} 不是同一个 Supabase 项目。")


def describe(error: BaseException) -> str:
    """异常的类型，数据库错误再加五位 SQLSTATE。不带原文（理由见模块说明）。"""
    if isinstance(error, DBAPIError) and error.orig is not None:
        error = error.orig
    code = getattr(error, "sqlstate", None)
    return type(error).__name__ + (f"，SQLSTATE {code}" if code else "")


class QuietParser(argparse.ArgumentParser):
    """argparse 的报错会引用参数的值（例如 ``--execute=<值>``）；换成不带值的 ``UsageError``。"""

    def error(self, message: str) -> NoReturn:
        raise UsageError(
            "命令行参数不对（不回显）。--user-id 和 --email 必须各给一次；--execute 和 --verify "
            "不带值，不能同时用。用 --help 看用法。"
        )


class Once(argparse.Action):
    """同一个参数只能给一次：``--user-id a --user-id b`` 不能悄悄只取最后一个。"""

    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest, None) is not None:
            parser.error("repeated")
        setattr(namespace, self.dest, values)


@dataclass(frozen=True)
class Request:
    user_id: UUID
    email: str
    execute: bool
    verify: bool
    deleted_team_id: UUID | None


def parse_arguments(argv: list[str]) -> Request:
    """解析命令行。不认识的参数不回显（有人可能误把密钥当参数传进来）。"""
    parser = QuietParser(
        prog="delete-user.py",
        allow_abbrev=False,
        description=(
            "删除一个用户：默认只预览；--execute 执行；--verify 只核对。密钥只从环境变量读。"
        ),
    )
    parser.add_argument("--user-id", action=Once, required=True, help="用户编号（UUID）")
    parser.add_argument("--email", action=Once, required=True, help="这个账号的邮箱")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--execute", action="store_true", help="真正执行（会要求再输入邮箱）")
    mode.add_argument("--verify", action="store_true", help="只核对删除结果，不做任何修改")
    parser.add_argument(
        "--deleted-team-id",
        action=Once,
        help="和 --verify 一起用：再核对这个已删除的团队没有留下任何行",
    )
    known, unknown = parser.parse_known_args(argv)
    if unknown:
        raise UsageError(
            f"有 {len(unknown)} 个不认识的参数（不回显）。一次只处理一个账号；密钥只从环境变量读。"
        )
    try:
        user_id = UUID(known.user_id)
        team_id = UUID(known.deleted_team_id) if known.deleted_team_id else None
    except ValueError:
        raise UsageError("--user-id 和 --deleted-team-id 必须是完整的 UUID。") from None
    email = known.email.strip()
    if not EMAIL_PATTERN.match(email):
        raise UsageError("--email 必须是一个完整的邮箱地址，不接受名单和通配符。")
    if team_id and not known.verify:
        raise UsageError("--deleted-team-id 只能和 --verify 一起用。")
    return Request(user_id, email, known.execute, known.verify, team_id)


# ---------------------------------------------------------------- 认人


def obfuscated_email(user_id: UUID, email: str) -> str:
    """认证服务软删除账号时写进 ``auth.users.email`` 的值。

    supabase/auth 的 ``obfuscateValue``：SHA-256(用户编号 + 邮箱) 的 URL 安全 Base64，不带填充。
    脚本靠它在账号已经软删除之后仍能核对“编号和邮箱是同一个账号”。算法来自认证服务源码，
    本机栈（gotrue v2.196.0）上有测试；云端版本不同、算法变了时，已删除的账号会被判为对不上
    （拒绝，什么都不改），不会误删别人。
    """
    digest = hashlib.sha256((str(user_id) + email).encode()).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


@dataclass(frozen=True)
class Account:
    """``auth.users`` 里这一行现在的状态（数据库一侧）。"""

    email: str
    created_at: datetime | None
    last_sign_in_at: datetime | None
    deleted_at: datetime | None
    has_password: bool
    sessions: int


async def load_account(session: AsyncSession, user_id: UUID) -> Account | None:
    row = (
        await session.execute(
            text(
                """SELECT coalesce(u.email, '') AS email, u.created_at, u.last_sign_in_at,
                          u.deleted_at, coalesce(u.encrypted_password, '') <> '' AS has_password,
                          (SELECT count(*) FROM auth.sessions s WHERE s.user_id = u.id) AS sessions
                   FROM auth.users u WHERE u.id = :user"""
            ),
            {"user": user_id},
        )
    ).first()
    if row is None:
        return None
    return Account(
        row.email,
        row.created_at,
        row.last_sign_in_at,
        row.deleted_at,
        row.has_password,
        row.sessions,
    )


@dataclass(frozen=True)
class AuthIdentity:
    """认证服务一侧用来认人的两项。"""

    email: str
    created_at: datetime


class AuthAdmin:
    """认证服务管理接口里脚本用到的两个请求。客户端由应用的工厂构造，不读代理变量。"""

    def __init__(self, client: httpx.AsyncClient, config: Config):
        self.client = client
        self.base = config.supabase_url + "/auth/v1/admin/users/"
        self.headers = {
            "apikey": config.service_key,
            "Authorization": "Bearer " + config.service_key,
        }

    async def identity_of(self, user_id: UUID) -> AuthIdentity | None:
        """这个编号在认证服务里的邮箱和建立时间；认证服务没有这个编号时返回 None。"""
        try:
            # httpx 的超时只管“多久没收到数据”；对方一点一点地回答时永远不触发，所以再加总时限。
            async with asyncio.timeout(HTTP_TIMEOUT_SECONDS):
                response = await self.client.get(self.base + str(user_id), headers=self.headers)
        except (httpx.HTTPError, TimeoutError) as error:
            raise Incomplete(f"连不上认证服务（{type(error).__name__}），什么都没改。") from None
        if response.status_code == 404:
            return None
        if response.status_code != 200:
            raise Incomplete(
                f"认证服务管理接口返回 HTTP {response.status_code}"
                "（地址或密钥不对？），什么都没改。"
            )
        try:
            body = response.json()
            return AuthIdentity(
                str(body.get("email") or ""), datetime.fromisoformat(body["created_at"])
            )
        except (ValueError, KeyError, TypeError, AttributeError):
            raise Incomplete("认证服务管理接口的回答看不懂，什么都没改。") from None

    async def soft_delete(self, user_id: UUID) -> None:
        """软删除账号。失败时抛 ``Incomplete``：数据库部分此时已经提交，重跑只补这一步。"""
        retry = (
            "数据库部分已经完成；原样再运行一次会补完。"
            "如果他在这之前又打开过应用，会要求输入他新团队的名字。"
        )
        try:
            async with asyncio.timeout(HTTP_TIMEOUT_SECONDS):
                response = await self.client.request(
                    "DELETE",
                    self.base + str(user_id),
                    headers=self.headers,
                    json={"should_soft_delete": True},
                )
        except (httpx.HTTPError, TimeoutError) as error:
            raise Incomplete(
                f"没有收到软删除账号的结果（{type(error).__name__}），不确定做没做。{retry}"
            ) from None
        if response.status_code != 200:
            raise Incomplete(f"软删除账号失败（HTTP {response.status_code}）。{retry}")


def check_identity(
    request: Request, account: Account | None, identity: AuthIdentity | None
) -> None:
    """编号、邮箱、数据库和认证服务四者必须指向同一个账号，否则抛 ``Refused``。

    建立时间也要一致：它建好之后不再变，软删除也不改，所以两个项目里分别建的同编号同邮箱的账号
    （本机的两个测试栈就可能这样）在这里被认出来。
    """
    if account is None:
        raise Refused("数据库里没有这个用户编号。什么都没改。")
    if identity is None:
        raise Refused(
            "认证服务里没有这个用户编号：数据库和认证服务不是同一个项目，或账号已被彻底删除。什么都没改。"
        )
    if account.deleted_at is None:
        matches = account.email.lower() == request.email.lower()
    else:
        candidates = {request.email, request.email.lower()}
        matches = account.email in {obfuscated_email(request.user_id, e) for e in candidates}
    if not matches:
        raise Refused("用户编号和邮箱对不上同一个账号。什么都没改。")
    if (identity.email.lower(), identity.created_at) != (
        account.email.lower(),
        account.created_at,
    ):
        raise Refused(
            "同一个用户编号在数据库和认证服务里的邮箱或建立时间不一致："
            "它们不是同一个项目。什么都没改。"
        )


# ---------------------------------------------------------------- 数据库：计划和执行


@dataclass(frozen=True)
class Plan:
    """按当前数据算出的“要做什么”。预览时不加锁；执行时在锁内重新算一遍。

    ``action``：``none`` 没有在职的团队；``remove`` 按移除成员处理并转交随手记；
    ``delete_team`` 他是唯一在职成员，删除整个团队；``refuse`` 他是唯一在职管理员而团队里还有别人。
    """

    action: str = "none"
    team_id: UUID | None = None
    team_name: str = ""
    role: str = ""
    active_members: int = 0
    heir: Actor | None = None
    open_notes: int = 0
    customers: int = 0
    profiles: int = 0
    preferences: int = 0
    receipts: int = 0

    @property
    def has_database_work(self) -> bool:
        return self.action != "none" or bool(self.profiles or self.preferences or self.receipts)


@dataclass
class Progress:
    """停下来时告诉操作人：停在哪一步（``step``），改了什么（``note``）。每过一步更新一次。"""

    note: str = "什么都没改。"
    step: str = ""
    seconds: float = 0  #: 这一步里一条语句在服务器上的上限
    locking: bool = False  #: 正在数据库事务里，可能已经拿到团队的锁

    def rerun(self, *, statement_over: bool) -> str:
        """怎么重跑。断网时数据库不知道脚本已经停下，旧会话会留着锁，所以写明先等几秒。

        ``statement_over``：服务器上那条语句已经到过上限，只剩“事务空闲”那段时间；否则
        （Ctrl+C、连接断了）语句可能还在执行，要把它的上限也算进去。
        """
        if not self.locking:
            return "原样再运行一次是安全的。"
        seconds = IDLE_TRANSACTION_SECONDS + (0 if statement_over else self.seconds)
        return (
            f"请等 {round(seconds)} 秒再原样运行一次：数据库可能还留着这次的锁，到时间会自己放开。"
        )


async def begin_step(
    session: AsyncSession, progress: Progress, step: str, seconds: float | None = None
) -> None:
    """开始一步：记下名字，并给本事务后面的每条语句设上限（默认 ``STATEMENT_SECONDS``）。

    上限有两道（和 API 的运行连接一样）：服务器的由 PostgreSQL 执行，到时间取消语句；客户端的在
    ``BoundedConnection`` 里，数据库完全不回应、服务器的取消传不过来时靠它结束。

    为什么用 ``set_config(…, true)``（等于 ``SET LOCAL``）而不用连接的启动参数：启动参数要放进
    ``options``，共享连接池用同一个字段认项目，还可能丢掉它。只在本事务内有效，所以每个新事务都要
    先调用一次。``.NET`` 类比：每条命令的 ``CommandTimeout``，但服务器自己也会执行。
    """
    progress.step = step
    seconds = STATEMENT_SECONDS if seconds is None else seconds
    progress.seconds = seconds
    connection = await (await session.connection()).get_raw_connection()
    connection.driver_connection.answer_seconds = seconds + CLIENT_MARGIN_SECONDS
    await session.execute(
        text(
            """SELECT set_config('statement_timeout', :statement, true),
                      set_config('lock_timeout', :lock, true),
                      set_config('idle_in_transaction_session_timeout', :idle, true)"""
        ),
        {
            "statement": f"{round(seconds * 1000)}ms",
            "lock": f"{round(LOCK_SECONDS * 1000)}ms",
            "idle": f"{round(IDLE_TRANSACTION_SECONDS * 1000)}ms",
        },
    )


async def scalar(session: AsyncSession, sql: str, **params) -> int:
    return (await session.execute(text(sql), params)).scalar_one()


async def preflight(session: AsyncSession) -> None:
    """迁移角色必须能绕过 RLS，库的 revision 必须是程序期望的（理由见模块说明）。"""
    row = (
        await session.execute(
            text(
                """SELECT (SELECT rolsuper OR rolbypassrls FROM pg_roles
                           WHERE rolname = current_user) AS bypasses_rls,
                          (SELECT array_agg(version_num)
                           FROM public.alembic_version) AS revisions"""
            )
        )
    ).one()
    if not row.bypasses_rls:
        raise Refused(
            "这个数据库角色不能绕过 RLS，在业务表里看不到任何行；请用迁移角色的连接。什么都没改。"
        )
    if list(row.revisions or []) != [EXPECTED_SCHEMA_REVISION]:
        raise Refused(
            f"数据库修订号是 {row.revisions}，程序需要 {EXPECTED_SCHEMA_REVISION}；"
            "先完成迁移。什么都没改。"
        )


async def active_team(session: AsyncSession, user_id: UUID) -> UUID | None:
    return (
        await session.execute(
            text(
                "SELECT team_id FROM app.team_members WHERE user_id = :user AND removed_at IS NULL"
            ),
            {"user": user_id},
        )
    ).scalar_one_or_none()


async def read_plan(
    session: AsyncSession, user_id: UUID, progress: Progress, *, lock: bool
) -> Plan:
    """读出计划。``lock=True`` 时先按“团队行 → 成员行”加锁，再读（必须在事务里）。

    为什么先锁再判断：不锁的话，判断“还有别的管理员”之后、移除之前，那位管理员可能刚好被降级或
    移除，团队就没有管理员了。锁住团队行后，应用里所有成员关系变更（它们都先锁团队行）都要等；
    再锁住全部成员行，这些成员正在进行的上传（持有成员行的共享锁）也先做完。
    等锁期间他的团队变了（例如被移除、接受了别的邀请）就拒绝，让操作人重新预览。
    """
    # 加锁的语句可以等满 LOCK_SECONDS，所以语句的上限要更宽，让等锁超时先发生（55P03）。
    if lock:
        await begin_step(session, progress, "锁住团队和成员", LOCK_SECONDS + STATEMENT_SECONDS)
    else:
        await begin_step(session, progress, "读取预览")
    team_id = await active_team(session, user_id)
    if lock and team_id is not None:
        await session.execute(
            text("SELECT 1 FROM app.teams WHERE id = :team FOR NO KEY UPDATE"), {"team": team_id}
        )
        await session.execute(
            text(
                "SELECT 1 FROM app.team_members WHERE team_id = :team ORDER BY user_id FOR UPDATE"
            ),
            {"team": team_id},
        )
        if await active_team(session, user_id) != team_id:
            raise Refused("等待锁的时候他的团队变了。什么都没改，请重新预览。")
    if lock:
        await begin_step(session, progress, "在锁内重新读取团队的情况")
    leftovers = {
        "profiles": await scalar(
            session, "SELECT count(*) FROM app.profiles WHERE user_id = :user", user=user_id
        ),
        "preferences": await scalar(
            session,
            "SELECT count(*) FROM app.member_preferences WHERE user_id = :user",
            user=user_id,
        ),
        "receipts": await scalar(
            session, "SELECT count(*) FROM app.sync_receipts WHERE user_id = :user", user=user_id
        ),
    }
    if team_id is None:
        return Plan(**leftovers)
    team_name = (
        await session.execute(
            text("SELECT name FROM app.teams WHERE id = :team"), {"team": team_id}
        )
    ).scalar_one()
    members = (
        await session.execute(
            text(
                """SELECT user_id, role, membership_epoch FROM app.team_members
                   WHERE team_id = :team AND removed_at IS NULL ORDER BY joined_at, user_id"""
            ),
            {"team": team_id},
        )
    ).all()
    role = next(member.role for member in members if member.user_id == user_id)
    others = [member for member in members if member.user_id != user_id]
    # 按加入时间排好序，第一位就是“最早加入的在职管理员”。
    other_admins = [member for member in others if member.role == "admin"]
    common = {
        "team_id": team_id,
        "team_name": team_name,
        "role": role,
        "active_members": len(members),
        **leftovers,
    }
    if not others:
        customers = await scalar(
            session, "SELECT count(*) FROM app.leads WHERE team_id = :team", team=team_id
        )
        return Plan(action="delete_team", customers=customers, **common)
    if not other_admins:
        return Plan(action="refuse", **common)
    first = other_admins[0]
    heir = Actor(
        user_id=first.user_id,
        team_id=team_id,
        role="admin",
        membership_epoch=first.membership_epoch,
        display_name=await scalar(session, "SELECT app._display_name(:user)", user=first.user_id),
    )
    # 条件和 transfer_open_notes 的查询相同：只数没有分配给客户的随手记。
    open_notes = await scalar(
        session,
        """SELECT count(*) FROM app.messages
           WHERE team_id = :team AND conversation_kind = 'notes'
             AND notes_holder_id = :user AND resolution IS DISTINCT FROM 'customer'""",
        team=team_id,
        user=user_id,
    )
    return Plan(action="remove", heir=heir, open_notes=open_notes, **common)


@dataclass
class Done:
    """这次运行实际改了多少行；全部进摘要。"""

    members_removed: int = 0
    notes_transferred: int = 0
    teams_deleted: int = 0
    customers_deleted: int = 0
    profiles_deleted: int = 0
    preferences_deleted: int = 0
    receipts_deleted: int = 0
    accounts_soft_deleted: int = 0
    deleted_team_id: UUID | None = None


def refuse_sole_admin(plan: Plan) -> Refused:
    return Refused(
        f"他是团队唯一的在职管理员，团队里还有 {plan.active_members - 1} 位在职成员。"
        "先请他在应用里把另一位成员升为管理员，再运行。什么都没改。"
    )


async def run_database_part(
    engine: AsyncEngine,
    user_id: UUID,
    previewed: Plan,
    typed_team_name: str | None,
    progress: Progress,
) -> Done:
    """数据库部分：一个事务。提交之前任何一步失败或被拒绝，整个事务回滚，什么都不留下。

    提交这一步单独处理：发出 COMMIT 之后连接断了，不知道数据库做没做，抛 ``Incomplete`` 说明
    结果不确定。重跑是安全的：每一步按当前状态判断。

    ``previewed`` 是操作人确认时看到的计划。锁内重新算出的计划和它做的事不一样（例如预览时
    是移除成员、现在变成要删团队）就拒绝：操作人确认的不是现在要做的事。
    """
    done = Done()
    async with AsyncSession(engine) as session:  # 没有走到 commit 就离开时自动回滚
        await begin_step(session, progress, CONNECT_STEP)
        await preflight(session)
        progress.locking = True
        plan = await read_plan(session, user_id, progress, lock=True)
        if plan.action == "refuse":
            raise refuse_sole_admin(plan)
        if (plan.action, plan.team_id) != (previewed.action, previewed.team_id):
            raise Refused("确认之后情况变了（团队或成员有变化）。什么都没改，请重新预览。")
        if plan.action == "delete_team":
            if typed_team_name is None or typed_team_name != visible(plan.team_name):
                raise Refused("输入的团队名和团队现在的名字不一致。什么都没改。")
            # 全部成员行已经锁住，没有进行中的上传；这时才把团队行锁升级成 FOR UPDATE 再删
            # （和应用里接受邀请时删除空团队的顺序相同）。外键级联删掉团队的全部数据。
            await begin_step(session, progress, "删除整个团队", TEAM_DELETE_SECONDS)
            minutes = round(TEAM_DELETE_SECONDS / 60)
            print(f"正在删除整个团队；客户很多时要几分钟，最多等 {minutes} 分钟。", flush=True)
            await session.execute(
                text("SELECT 1 FROM app.teams WHERE id = :team FOR UPDATE"), {"team": plan.team_id}
            )
            done.customers_deleted = plan.customers
            done.teams_deleted = (
                await session.execute(
                    text("DELETE FROM app.teams WHERE id = :team"), {"team": plan.team_id}
                )
            ).rowcount
            done.deleted_team_id = plan.team_id
        elif plan.action == "remove":
            assert plan.heir is not None
            # 复用应用的“移除成员”：app.remove_member 要求调用者是本团队管理员，所以在这个事务里
            # 把身份设成接收随手记的那位管理员（removed_by 记的也是他）。set_config 的第三个参数
            # true 表示只在本事务内有效。
            await begin_step(session, progress, "移除成员、转交随手记")
            await session.execute(
                text("SELECT set_config('app.user_id', :heir, true)"),
                {"heir": str(plan.heir.user_id)},
            )
            await session.execute(text("SELECT app.remove_member(:user)"), {"user": user_id})
            done.members_removed = 1
            done.notes_transferred = await SqlTeamData(session).transfer_open_notes(
                plan.heir, user_id
            )
            await session.execute(text("SELECT set_config('app.user_id', '', true)"))
        await begin_step(session, progress, "删除个人资料、偏好和上传回执")
        for table, attribute in (
            ("member_preferences", "preferences_deleted"),
            ("sync_receipts", "receipts_deleted"),
            ("profiles", "profiles_deleted"),
        ):
            result = await session.execute(
                text(f"DELETE FROM app.{table} WHERE user_id = :user"), {"user": user_id}
            )
            setattr(done, attribute, result.rowcount)
        progress.step = "提交"
        progress.note = "正在等数据库提交的结果，不确定数据库部分做没做；登录账号还没删。"
        try:
            await session.commit()
        except Exception as error:  # noqa: BLE001 - 不论哪种错误，结果都不确定
            raise Incomplete(
                f"没有收到数据库提交的结果（{describe(error)}），不确定数据库部分做没做；"
                f"登录账号还没删。{progress.rerun(statement_over=True)}"
                "脚本会按现在的状态核对并补完；想先看做没做，用 --verify。"
            ) from None
        progress.locking = False
        progress.note = "数据库部分已经提交；原样再运行一次会补完剩下的步骤。"
    return done


# ---------------------------------------------------------------- 核对


@dataclass(frozen=True)
class Check:
    label: str
    count: int
    expected: int

    @property
    def passed(self) -> bool:
        return self.count == self.expected


async def team_leftovers(session: AsyncSession, team_id: UUID) -> int:
    """已删除的团队在 app schema 里还剩多少行：团队行，加上每张带 ``team_id`` 列的表。"""
    tables = (
        await session.execute(
            text(
                """SELECT table_name FROM information_schema.columns
                   WHERE table_schema = 'app' AND column_name = 'team_id' ORDER BY table_name"""
            )
        )
    ).scalars()
    total = await scalar(session, "SELECT count(*) FROM app.teams WHERE id = :team", team=team_id)
    for table in tables:
        total += await scalar(
            session, f'SELECT count(*) FROM app."{table}" WHERE team_id = :team', team=team_id
        )
    return total


async def verify(
    session: AsyncSession, request: Request, deleted_team_id: UUID | None
) -> list[Check]:
    """只读。每一项是一个条数和它应该等于的值（ADR 0014“删除用户”的核对清单）。"""
    user = request.user_id
    checks = [
        Check(
            "在职成员行",
            await scalar(
                session,
                "SELECT count(*) FROM app.team_members "
                "WHERE user_id = :user AND removed_at IS NULL",
                user=user,
            ),
            0,
        ),
        Check(
            "个人资料",
            await scalar(
                session, "SELECT count(*) FROM app.profiles WHERE user_id = :user", user=user
            ),
            0,
        ),
        Check(
            "偏好",
            await scalar(
                session,
                "SELECT count(*) FROM app.member_preferences WHERE user_id = :user",
                user=user,
            ),
            0,
        ),
        Check(
            "上传回执",
            await scalar(
                session, "SELECT count(*) FROM app.sync_receipts WHERE user_id = :user", user=user
            ),
            0,
        ),
        Check(
            "他名下未分配的随手记",
            await scalar(
                session,
                """SELECT count(*) FROM app.messages
                   WHERE conversation_kind = 'notes' AND notes_holder_id = :user
                     AND resolution IS DISTINCT FROM 'customer'""",
                user=user,
            ),
            0,
        ),
    ]
    if deleted_team_id is not None:
        checks.append(
            Check("已删除团队留下的行", await team_leftovers(session, deleted_team_id), 0)
        )
    account = await load_account(session, user)
    if account is None:
        checks.append(Check("账号行（应保留，软删除）", 0, 1))
        return checks
    checks += [
        Check("账号有删除时间", int(account.deleted_at is not None), 1),
        Check("邮箱仍是原文", int(account.email.lower() == request.email.lower()), 0),
        Check("账号有密码", int(account.has_password), 0),
        Check("登录会话", account.sessions, 0),
    ]
    return checks


# ---------------------------------------------------------------- 输出


def show_time(value: datetime | None) -> str:
    return value.astimezone(UTC).strftime("%Y-%m-%d %H:%M:%S UTC") if value else "无"


def visible(name: str) -> str:
    """把名字里看不见或会改变版面的字符写成转义，保证输出只占一行、和操作人看到的一致。

    应用允许团队名里有换行、ESC 和反向书写字符，原样打印能伪造出“会删团队：否”这样的行。
    反斜杠写成 ``\\\\``，换行写成 ``\\n``，其他控制、格式字符和普通空格以外的空白写成 ``\\uXXXX``。
    转义可逆（不同的名字结果一定不同），所以确认团队名时要求照着显示的写法输入。
    """
    shown = []
    for char in name:
        if char == "\\":
            shown.append("\\\\")
        elif char == "\n":
            shown.append("\\n")
        elif char != " " and unicodedata.category(char)[0] in "CZ":
            shown.append(f"\\u{ord(char):04x}" if ord(char) < 0x10000 else f"\\U{ord(char):08x}")
        else:
            shown.append(char)
    return "".join(shown)


def print_preview(request: Request, account: Account, plan: Plan) -> None:
    """预览：只有账号和团队层面的事实与条数，不显示客户内容，也不回显邮箱。"""
    state = f"已软删除（{show_time(account.deleted_at)}）" if account.deleted_at else "未删除"
    print(f"用户编号：{request.user_id}")
    print(f"账号建立时间：{show_time(account.created_at)}")
    print(f"最近登录：{show_time(account.last_sign_in_at)}")
    print(f"账号状态：{state}")
    if plan.team_id is None:
        print("所在团队：没有在职的团队")
    else:
        role = "管理员" if plan.role == "admin" else "成员"
        print(f"所在团队：{visible(plan.team_name)}（{plan.team_id}），角色：{role}")
        print(f"团队在职人数：{plan.active_members}")
    print("将要做的事：")
    if plan.action == "refuse":
        print("  - 拒绝：他是团队唯一的在职管理员，团队里还有别的在职成员。")
        print("    先请他在应用里把另一位成员升为管理员。")
        return
    if plan.action == "delete_team":
        print(
            "  - 会删团队：是。他是团队唯一的在职成员，"
            f"删除整个团队和其中全部 {plan.customers} 个客户。"
        )
        print("    执行时要照上面显示的写法再输入团队名。删除前请提醒本人先导出 Excel。")
    elif plan.action == "remove":
        assert plan.heir is not None
        print("  - 会删团队：否。成员行标为已移除，他录入的客户和记录留给团队。")
        print(
            f"  - 转交 {plan.open_notes} 条未分配的随手记给最早加入的在职管理员："
            f"{visible(plan.heir.display_name)}（{plan.heir.user_id}）"
        )
    print(
        f"  - 删除个人资料 {plan.profiles} 行、偏好 {plan.preferences} 行、"
        f"上传回执 {plan.receipts} 行"
    )
    if account.deleted_at is None:
        print("  - 软删除登录账号（邮箱换成哈希、清空密码、结束全部登录会话）")
    else:
        print("  - 登录账号已经软删除，不再调用认证服务")


def print_summary(request: Request, done: Done, checks: list[Check]) -> bool:
    """留档用的摘要：只有用户编号、时间和各项条数。返回核对是否全部通过。"""
    passed = all(check.passed for check in checks)
    print("==== 删除用户摘要（请留档）====")
    print(f"用户编号：{request.user_id}")
    print(f"时间：{show_time(datetime.now(UTC))}")
    print("本次运行修改的条数：")
    for label, count in (
        ("成员行标为已移除", done.members_removed),
        ("转交的随手记", done.notes_transferred),
        ("删除的团队", done.teams_deleted),
        ("随团队删除的客户", done.customers_deleted),
        ("删除的个人资料", done.profiles_deleted),
        ("删除的偏好", done.preferences_deleted),
        ("删除的上传回执", done.receipts_deleted),
        ("软删除的账号", done.accounts_soft_deleted),
    ):
        print(f"  {label}：{count}")
    print("核对（现在的条数，括号里是应有的值）：")
    for check in checks:
        mark = "通过" if check.passed else "未通过"
        print(f"  {check.label}：{check.count}（应为 {check.expected}）{mark}")
    print(f"核对结果：{'全部通过' if passed else '未通过'}")
    return passed


def confirm(prompt: str) -> str:
    """让操作人再输入一遍；读不到输入（非交互、没有标准输入）时拒绝。此时没有打开的事务。

    等输入期间换回 Python 默认的 Ctrl+C 处理：``asyncio.run`` 装的那个只取消任务，要等到下一个
    ``await`` 才生效，而这里是同步读取，操作人得再按一次回车才停得下来。
    """
    print(prompt, end="", flush=True)
    previous = signal.signal(signal.SIGINT, signal.default_int_handler)
    try:
        line = sys.stdin.readline()
    finally:
        signal.signal(signal.SIGINT, previous)
    if not line:
        raise Refused("没有读到确认输入。什么都没改。")
    return line.rstrip("\r\n")


# ---------------------------------------------------------------- 主流程


CONNECT_STEP = "连接数据库，检查角色和修订号"


class DatabaseNoAnswer(psycopg.OperationalError):
    """客户端等到上限也没有收到数据库的回应；连接已经丢掉。"""


class BoundedConnection(psycopg.AsyncConnection):
    """每次等数据库回应都有上限的 psycopg 连接。

    psycopg 建好连接之后的所有等待（语句、COMMIT、ROLLBACK、驱动自己的查询）都经过 ``wait``，所以
    上限只写在这一处。到上限时直接关掉连接，不用 psycopg 原来的做法：它先请服务器取消，再继续等
    那条语句的回应，数据库不回应时这一等没有尽头。没提交的事务由服务器回滚。
    """

    answer_seconds: float = STATEMENT_SECONDS + CLIENT_MARGIN_SECONDS

    async def wait(self, gen, interval: float = 0.1):
        try:
            async with asyncio.timeout(self.answer_seconds):
                return await psycopg.waiting.wait_async(gen, self.pgconn.socket, interval=interval)
        except TimeoutError:
            await self.close()
            raise DatabaseNoAnswer("no answer from the database") from None
        except asyncio.CancelledError:  # Ctrl+C
            # 请服务器停下那条语句，免得它等锁等到上限、一直占着已经拿到的锁。请求送不到也没关系：
            # 连接关掉以后事务不会提交。
            try:
                await self.cancel_safe(timeout=CANCEL_SECONDS)
            except psycopg.Error:
                pass
            await self.close()
            raise


def connect_limit(url: URL) -> float:
    """建立一条连接（域名查询、TLS、登录合计）的上限，秒。

    连接串里写了 ``connect_timeout`` 就用它，最多 60 秒；0 在 libpq 里是一直等，按没写处理。
    写得不是数字时用默认值，错误由驱动报告。
    """
    value = str(url.query.get("connect_timeout", ""))
    asked = int(value) if value.isascii() and value.isdigit() else 0
    return min(asked, 60) or CONNECT_SECONDS


def engine_for(config: Config) -> AsyncEngine:
    """迁移连接的异步引擎。不用连接池：脚本只跑一次，连接随事务关闭。

    连接串的驱动统一换成 psycopg（迁移用的也是它）；SQLAlchemy 的 psycopg 方言同时支持同步和
    异步，``transfer_open_notes`` 需要 ``AsyncSession``。连接换成带上限的 ``BoundedConnection``。
    """
    url = config.database_url.set(drivername="postgresql+psycopg")

    async def connect(*args, **kwargs) -> BoundedConnection:
        async with asyncio.timeout(connect_limit(url)):
            return await BoundedConnection.connect(*args, **kwargs)

    return create_async_engine(url, poolclass=NullPool, connect_args={"async_creator_fn": connect})


def timed_out(error: BaseException) -> bool:
    """是不是“到了上限”：建连、客户端等回应，或服务器取消语句、等锁超时、事务空闲太久。"""
    if isinstance(error, DBAPIError) and error.orig is not None:
        error = error.orig
    return (
        isinstance(error, TimeoutError | DatabaseNoAnswer | psycopg.errors.ConnectionTimeout)
        or getattr(error, "sqlstate", None) in TIMEOUT_STATES
    )


async def wake_regularly() -> None:
    """让事件循环每 0.2 秒醒一次。Windows 的 ``select`` 不会被 Ctrl+C 打断，没有这个任务时，
    等认证服务回答期间按 Ctrl+C 要等到回答或超时才生效。"""
    while True:
        await asyncio.sleep(0.2)


async def run(request: Request, config: Config, progress: Progress) -> int:
    waker = asyncio.create_task(wake_regularly())
    engine = engine_for(config)
    outbound = OutboundHttp()
    try:
        async with outbound.async_client(Purpose.AUTH, timeout=HTTP_TIMEOUT_SECONDS) as client:
            return await run_with(request, engine, AuthAdmin(client, config), progress)
    finally:
        waker.cancel()
        await engine.dispose()


async def run_with(
    request: Request, engine: AsyncEngine, auth: AuthAdmin, progress: Progress
) -> int:
    async with AsyncSession(engine) as session:
        await begin_step(session, progress, CONNECT_STEP)
        await preflight(session)
        await begin_step(session, progress, "读取账号")
        account = await load_account(session, request.user_id)
        await session.rollback()  # 只读过；等认证服务回答时不开着事务
        check_identity(request, account, await auth.identity_of(request.user_id))
        assert account is not None
        if request.verify:
            await begin_step(session, progress, "核对")
            checks = await verify(session, request, request.deleted_team_id)
            return EXIT_OK if print_summary(request, Done(), checks) else EXIT_INCOMPLETE
        plan = await read_plan(session, request.user_id, progress, lock=False)
    print_preview(request, account, plan)
    if not request.execute:
        if plan.action == "refuse":
            return EXIT_REFUSED
        print("这是预览，没有做任何修改。确认无误后加 --execute 再运行。")
        return EXIT_OK
    if plan.action == "refuse":
        raise refuse_sole_admin(plan)

    done = Done()
    if plan.has_database_work or account.deleted_at is None:
        if (
            confirm("确认删除：请再输入一遍这个账号的邮箱：").strip().lower()
            != request.email.lower()
        ):
            raise Refused("两次输入的邮箱不一致。什么都没改。")
        typed_team_name = None
        if plan.action == "delete_team":
            typed_team_name = confirm(
                "这会删除整个团队和其中全部客户。请照上面显示的写法输入团队名确认："
            )
        if plan.has_database_work:
            done = await run_database_part(engine, request.user_id, plan, typed_team_name, progress)
            print("数据库部分已提交。")
        if account.deleted_at is None:
            progress.note = "数据库部分已经完成，不确定登录账号删没删；原样再运行一次会补完。"
            await auth.soft_delete(request.user_id)
            done.accounts_soft_deleted = 1
            progress.note = "删除已经做完，只是没有核对完；用 --verify 再核对一次。"
            print("登录账号已软删除。")
    else:
        print("这个账号已经删完，没有要做的事；下面只核对。")
    if done.deleted_team_id:
        print(f"已删除的团队编号：{done.deleted_team_id}（单独核对时用 --deleted-team-id）")

    async with AsyncSession(engine) as session:
        await begin_step(session, progress, "核对")
        checks = await verify(session, request, done.deleted_team_id)
    return EXIT_OK if print_summary(request, done, checks) else EXIT_INCOMPLETE


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")
    progress = Progress()
    try:
        request = parse_arguments(sys.argv[1:] if argv is None else argv)
        config = read_config(dict(os.environ))
        # psycopg 的异步连接不能用 Windows 默认的 Proactor 事件循环。
        loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
        return asyncio.run(run(request, config, progress), loop_factory=loop_factory)
    except UsageError as error:
        print(f"用法错误：{error}", file=sys.stderr)
        return EXIT_USAGE
    except Refused as error:
        print(f"已拒绝：{error}", file=sys.stderr)
        return EXIT_REFUSED
    except Incomplete as error:
        print(f"没有做完：{error}", file=sys.stderr)
        return EXIT_INCOMPLETE
    except KeyboardInterrupt:
        rerun = progress.rerun(statement_over=False)
        print(f"已中断（Ctrl+C）。{progress.note}{rerun}", file=sys.stderr)
        return EXIT_INCOMPLETE
    except Exception as error:  # noqa: BLE001 - 不打印调用栈和原文：可能带连接串或密码的片段
        if timed_out(error):
            print(
                f"超时：数据库没有在上限内完成“{progress.step}”（{describe(error)}）。"
                f"{progress.note}{progress.rerun(statement_over=True)}",
                file=sys.stderr,
            )
            return EXIT_INCOMPLETE
        rerun = progress.rerun(statement_over=False) if progress.locking else ""
        print(f"出错（{describe(error)}）。{progress.note}{rerun}", file=sys.stderr)
        return EXIT_INCOMPLETE


if __name__ == "__main__":
    logging.disable()  # 依赖库的日志（没有配置时打到 stderr）可能带异常原文
    sys.exit(main())

"""删除一个用户的运维脚本（EA-CLOUD-05，ADR 0014“删除用户”）。在维护环境里手工运行。

用法（三种模式，一次只处理一个账号）::

    python delete-user.py --user-id <用户编号> --email <邮箱>             # 只预览，什么都不改
    python delete-user.py --user-id <用户编号> --email <邮箱> --execute   # 执行；会要求再输入邮箱
    python delete-user.py --user-id <用户编号> --email <邮箱> --verify    # 只核对，什么都不改

三个环境变量，只从环境读，不接受命令行参数，也不读 ``.env`` 文件，任何输出里都不出现它们的值：

- ``MIGRATION_DATABASE_URL``：迁移用的数据库连接（``postgresql+psycopg://…``）；
- ``SUPABASE_URL``：Supabase 项目地址（必须是 https；只有本机回环地址可以用 http）；
- ``SUPABASE_SERVICE_ROLE_KEY``：Supabase 的管理密钥。API 进程不配置这个变量。

做什么（ADR 0014“删除用户”的流程）：

1. **认人**：必须同时给用户编号和邮箱。同一个编号在数据库（``auth.users``）和认证服务管理接口
   两边查到的邮箱必须一致，并且等于给出的邮箱；两边对不上说明数据库和认证服务不是同一个项目。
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

失败语义和退出码：0 成功（预览完成、删除并核对通过、单独核对通过）；1 没有做完或核对没有通过
（例如账号那一步失败，重跑即可）；2 参数或环境变量不对；3 拒绝（编号和邮箱对不上、唯一管理员、
确认输入不一致等），拒绝时什么都没改。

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
import os
import re
import sys
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import unquote, urlsplit
from uuid import UUID

_CHECKOUT_SRC = Path(__file__).resolve().parents[1] / "backend" / "src"
if _CHECKOUT_SRC.is_dir():  # 在仓库里运行；镜像里没有这个目录，靠 PYTHONPATH=/app/src
    sys.path.insert(0, str(_CHECKOUT_SRC))

import httpx  # noqa: E402
from sqlalchemy import text  # noqa: E402
from sqlalchemy.engine import make_url  # noqa: E402
from sqlalchemy.exc import ArgumentError  # noqa: E402
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, create_async_engine  # noqa: E402
from sqlalchemy.pool import NullPool  # noqa: E402

from app.modules.identity.domain.actor import Actor  # noqa: E402
from app.modules.leads.infrastructure.team_data import SqlTeamData  # noqa: E402
from app.shared.infrastructure.outbound import OutboundHttp, Purpose  # noqa: E402
from app.shared.infrastructure.role_check import EXPECTED_SCHEMA_REVISION  # noqa: E402

ENV_DATABASE = "MIGRATION_DATABASE_URL"
ENV_SUPABASE_URL = "SUPABASE_URL"
ENV_KEY = "SUPABASE_SERVICE_ROLE_KEY"
#: libpq 会用这些变量改写或补充连接串里已经写明的目标；设置了就拒绝运行。
PG_REFUSED_ENV = ("PGHOSTADDR", "PGSERVICE", "PGSERVICEFILE")
LOOPBACK_HOSTS = ("127.0.0.1", "::1", "localhost")
EMAIL_PATTERN = re.compile(r"^[^\s@,;*%?]+@[^\s@,;*%?]+$")
HTTP_TIMEOUT_SECONDS = 30.0
LOCK_TIMEOUT = "15s"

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

    database_url: str = field(repr=False)
    supabase_url: str = field(repr=False)
    service_key: str = field(repr=False)

    def secrets(self) -> list[str]:
        """不能出现在输出里的字符串：密钥、连接串、连接串里的密码（原文和解码后的）。"""
        password = urlsplit(self.database_url).password or ""
        found = {self.service_key, self.database_url, password, unquote(password)}
        return sorted((value for value in found if value), key=len, reverse=True)


def read_config(environ: dict[str, str]) -> Config:
    """只从环境变量读配置；缺失或格式不对时抛 ``UsageError``，信息里只有变量名。"""
    for name in PG_REFUSED_ENV:
        if environ.get(name):
            raise UsageError(f"环境变量 {name} 已设置，它会改变数据库连接的目标；先取消它再运行。")
    values = {
        name: environ.get(name, "").strip() for name in (ENV_DATABASE, ENV_SUPABASE_URL, ENV_KEY)
    }
    missing = [name for name, value in values.items() if not value]
    if missing:
        raise UsageError(
            f"缺少环境变量：{', '.join(missing)}（只从环境变量读，不接受命令行参数）。"
        )
    try:
        url = make_url(values[ENV_DATABASE])
    except ArgumentError:
        raise UsageError(f"{ENV_DATABASE} 不是合法的数据库连接串。") from None
    if url.get_backend_name() != "postgresql" or not url.host:
        raise UsageError(f"{ENV_DATABASE} 必须是写明主机的 PostgreSQL 连接串。")
    site = urlsplit(values[ENV_SUPABASE_URL])
    plain_http_allowed = site.scheme == "http" and site.hostname in LOOPBACK_HOSTS
    if (
        not site.hostname
        or not (site.scheme == "https" or plain_http_allowed)
        or site.username
        or site.password
        or site.query
        or site.fragment
        or site.path not in ("", "/")
    ):
        raise UsageError(
            f"{ENV_SUPABASE_URL} 必须是不带路径和凭证的 https 项目地址"
            "（只有本机回环地址可以用 http）。"
        )
    return Config(
        database_url=values[ENV_DATABASE],
        supabase_url=values[ENV_SUPABASE_URL].rstrip("/"),
        service_key=values[ENV_KEY],
    )


def redact(message: str, secrets: list[str]) -> str:
    """把密钥、连接串和数据库密码从要输出的文字里换成 ``***``。"""
    for secret in secrets:
        message = message.replace(secret, "***")
    return message


class Once(argparse.Action):
    """同一个参数只能给一次：``--user-id a --user-id b`` 不能悄悄只取最后一个。"""

    def __call__(self, parser, namespace, values, option_string=None):
        if getattr(namespace, self.dest, None) is not None:
            parser.error(f"{option_string} 只能给一次；一次只处理一个账号。")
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
    parser = argparse.ArgumentParser(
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


class AuthAdmin:
    """认证服务管理接口里脚本用到的两个请求。客户端由应用的工厂构造，不读代理变量。"""

    def __init__(self, client: httpx.AsyncClient, config: Config):
        self.client = client
        self.base = config.supabase_url + "/auth/v1/admin/users/"
        self.headers = {
            "apikey": config.service_key,
            "Authorization": "Bearer " + config.service_key,
        }

    async def email_of(self, user_id: UUID) -> str | None:
        """这个编号在认证服务里的邮箱；认证服务没有这个编号时返回 None。"""
        try:
            response = await self.client.get(self.base + str(user_id), headers=self.headers)
        except httpx.HTTPError as error:
            raise Incomplete(f"连不上认证服务（{type(error).__name__}），什么都没改。") from None
        if response.status_code == 404:
            return None
        if response.status_code != 200:
            raise Incomplete(
                f"认证服务管理接口返回 HTTP {response.status_code}"
                "（地址或密钥不对？），什么都没改。"
            )
        try:
            return str(response.json().get("email") or "")
        except ValueError:
            raise Incomplete("认证服务管理接口返回的不是 JSON，什么都没改。") from None

    async def soft_delete(self, user_id: UUID) -> None:
        """软删除账号。失败时抛 ``Incomplete``：数据库部分此时已经提交，重跑只补这一步。"""
        retry = "数据库部分已经完成；重新运行同一条命令只会补这一步。"
        try:
            response = await self.client.request(
                "DELETE",
                self.base + str(user_id),
                headers=self.headers,
                json={"should_soft_delete": True},
            )
        except httpx.HTTPError as error:
            raise Incomplete(f"软删除账号失败（{type(error).__name__}）。{retry}") from None
        if response.status_code != 200:
            raise Incomplete(f"软删除账号失败（HTTP {response.status_code}）。{retry}")


def check_identity(request: Request, account: Account | None, auth_email: str | None) -> None:
    """编号、邮箱、数据库和认证服务四者必须指向同一个账号，否则抛 ``Refused``。"""
    if account is None:
        raise Refused("数据库里没有这个用户编号。什么都没改。")
    if auth_email is None:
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
    if auth_email.lower() != account.email.lower():
        raise Refused(
            "同一个用户编号在数据库和认证服务里的邮箱不一致：它们不是同一个项目。什么都没改。"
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


async def read_plan(session: AsyncSession, user_id: UUID, *, lock: bool) -> Plan:
    """读出计划。``lock=True`` 时先按“团队行 → 成员行”加锁，再读（必须在事务里）。

    为什么先锁再判断：不锁的话，判断“还有别的管理员”之后、移除之前，那位管理员可能刚好被降级或
    移除，团队就没有管理员了。锁住团队行后，应用里所有成员关系变更（它们都先锁团队行）都要等；
    再锁住全部成员行，这些成员正在进行的上传（持有成员行的共享锁）也先做完。
    等锁期间他的团队变了（例如被移除、接受了别的邀请）就拒绝，让操作人重新预览。
    """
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
    engine: AsyncEngine, user_id: UUID, previewed: Plan, typed_team_name: str | None
) -> Done:
    """数据库部分：一个事务。任何一步失败或被拒绝，整个事务回滚，什么都不留下。

    ``previewed`` 是操作人确认时看到的计划。锁内重新算出的计划和它做的事不一样（例如预览时
    是移除成员、现在变成要删团队）就拒绝：操作人确认的不是现在要做的事。
    """
    done = Done()
    async with AsyncSession(engine) as session, session.begin():
        await session.execute(text(f"SET LOCAL lock_timeout = '{LOCK_TIMEOUT}'"))
        await preflight(session)
        plan = await read_plan(session, user_id, lock=True)
        if plan.action == "refuse":
            raise refuse_sole_admin(plan)
        if (plan.action, plan.team_id) != (previewed.action, previewed.team_id):
            raise Refused("确认之后情况变了（团队或成员有变化）。什么都没改，请重新预览。")
        if plan.action == "delete_team":
            if typed_team_name is None or typed_team_name != plan.team_name:
                raise Refused("输入的团队名和团队现在的名字不一致。什么都没改。")
            # 全部成员行已经锁住，没有进行中的上传；这时才把团队行锁升级成 FOR UPDATE 再删
            # （和应用里接受邀请时删除空团队的顺序相同）。外键级联删掉团队的全部数据。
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
        for table, attribute in (
            ("member_preferences", "preferences_deleted"),
            ("sync_receipts", "receipts_deleted"),
            ("profiles", "profiles_deleted"),
        ):
            result = await session.execute(
                text(f"DELETE FROM app.{table} WHERE user_id = :user"), {"user": user_id}
            )
            setattr(done, attribute, result.rowcount)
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
        print(f"所在团队：{plan.team_name}（{plan.team_id}），角色：{role}")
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
        print("    执行时要再输入团队名。删除前请提醒本人先导出 Excel。")
    elif plan.action == "remove":
        assert plan.heir is not None
        print("  - 会删团队：否。成员行标为已移除，他录入的客户和记录留给团队。")
        print(
            f"  - 转交 {plan.open_notes} 条未分配的随手记给最早加入的在职管理员："
            f"{plan.heir.display_name}（{plan.heir.user_id}）"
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
    """让操作人再输入一遍；读不到输入（非交互、没有标准输入）时拒绝。"""
    print(prompt, end="", flush=True)
    line = sys.stdin.readline()
    if not line:
        raise Refused("没有读到确认输入。什么都没改。")
    return line.rstrip("\r\n")


# ---------------------------------------------------------------- 主流程


def engine_for(config: Config) -> AsyncEngine:
    """迁移连接的异步引擎。不用连接池：脚本只跑一次，连接随事务关闭。

    连接串的驱动统一换成 psycopg（迁移用的也是它）；SQLAlchemy 的 psycopg 方言同时支持同步和
    异步，``transfer_open_notes`` 需要 ``AsyncSession``。
    """
    url = make_url(config.database_url).set(drivername="postgresql+psycopg")
    return create_async_engine(url, poolclass=NullPool)


async def run(request: Request, config: Config) -> int:
    engine = engine_for(config)
    outbound = OutboundHttp()
    try:
        async with outbound.async_client(Purpose.AUTH, timeout=HTTP_TIMEOUT_SECONDS) as client:
            return await run_with(request, engine, AuthAdmin(client, config))
    finally:
        await engine.dispose()


async def run_with(request: Request, engine: AsyncEngine, auth: AuthAdmin) -> int:
    async with AsyncSession(engine) as session:
        await preflight(session)
        account = await load_account(session, request.user_id)
        check_identity(request, account, await auth.email_of(request.user_id))
        assert account is not None
        if request.verify:
            checks = await verify(session, request, request.deleted_team_id)
            return EXIT_OK if print_summary(request, Done(), checks) else EXIT_INCOMPLETE
        plan = await read_plan(session, request.user_id, lock=False)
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
            typed_team_name = confirm("这会删除整个团队和其中全部客户。请输入团队名确认：")
        if plan.has_database_work:
            done = await run_database_part(engine, request.user_id, plan, typed_team_name)
            print("数据库部分已提交。")
        if account.deleted_at is None:
            await auth.soft_delete(request.user_id)
            done.accounts_soft_deleted = 1
            print("登录账号已软删除。")
    else:
        print("这个账号已经删完，没有要做的事；下面只核对。")
    if done.deleted_team_id:
        print(f"已删除的团队编号：{done.deleted_team_id}（单独核对时用 --deleted-team-id）")

    async with AsyncSession(engine) as session:
        checks = await verify(session, request, done.deleted_team_id)
    return EXIT_OK if print_summary(request, done, checks) else EXIT_INCOMPLETE


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(errors="replace")
    secrets: list[str] = []
    try:
        request = parse_arguments(sys.argv[1:] if argv is None else argv)
        config = read_config(dict(os.environ))
        secrets = config.secrets()
        # psycopg 的异步连接不能用 Windows 默认的 Proactor 事件循环。
        loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
        return asyncio.run(run(request, config), loop_factory=loop_factory)
    except UsageError as error:
        print(f"用法错误：{error}", file=sys.stderr)
        return EXIT_USAGE
    except Refused as error:
        print(f"已拒绝：{error}", file=sys.stderr)
        return EXIT_REFUSED
    except Incomplete as error:
        print(f"没有做完：{error}", file=sys.stderr)
        return EXIT_INCOMPLETE
    except Exception as error:  # noqa: BLE001 - 不打印调用栈和原始报错：可能带连接串
        detail = redact(f"{type(error).__name__}: {error}", secrets)
        print(f"出错，事务已回滚；已提交的步骤可以重跑补完：{detail}", file=sys.stderr)
        return EXIT_INCOMPLETE


if __name__ == "__main__":
    sys.exit(main())

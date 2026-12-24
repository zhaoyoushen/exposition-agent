"""数据库集成测试的团队辅助函数：真实 Auth 账号、真实 app_runtime 连接、真实 definer 函数。

- ``LocalAuth``：通过本地 Supabase Auth 管理接口创建/登录/删除测试账号（只允许本机地址）。
- ``runtime_url``/``admin_url``：把后端配置里的连接串转成 psycopg 同步连接串。
  runtime 是受 RLS 约束的 ``app_runtime``；admin 是迁移角色，只用于测试准备和清理
  （例如改写 recorded_at、删除测试团队），绝不在被测代码路径里使用。
- ``as_user``：在一个事务里设置 ``app.user_id``，与应用的短事务方式相同。

连接：所有到本地栈的数据库连接和 HTTP 请求都经 ``local_stack``（``connect_local``、
``local_http_client``），只到本机，PG*/代理环境变量不能把它们改到别处（EA-SEC-05）。

清理顺序：``team_members.user_id → auth.users`` 是 RESTRICT，所以先用迁移角色删除测试账号
所在的团队（级联删除全部业务数据），再删除账号（ADR 0014 第 11 节）。这一步由
``delete_test_users`` 完成；后端集成测试（``LocalAuth.cleanup``）和浏览器 e2e
（``tests/cleanup_test_users.py``，由 apps/web/tests 调用）共用它，不另写一套。
"""

from __future__ import annotations

import hashlib
import secrets
from contextlib import contextmanager
from uuid import UUID, uuid4

from local_stack import (
    CleanupRefused,
    connect_local,
    local_http_client,
    local_supabase_status,
    require_local_dsn,
    require_local_url,
    stack_status,
)
from psycopg.rows import dict_row
from submission_ids import REVIEW, review_body, with_ids

# 供测试导入：CleanupRefused、local_supabase_status、require_local_dsn 原来定义在这里。
__all__ = ["CleanupRefused", "local_supabase_status", "require_local_dsn", "require_local_url"]


def runtime_url(settings) -> str:
    return settings.database_url.get_secret_value().replace(
        "postgresql+asyncpg://", "postgresql://", 1
    )


def admin_url(settings) -> str:
    return settings.migration_database_url.get_secret_value().replace(
        "postgresql+psycopg://", "postgresql://", 1
    )


def delete_test_users(
    admin_dsn: str, auth_url: str, admin_headers: dict[str, str], user_ids: list[str]
) -> None:
    """删除本次测试创建的账号。

    先删它们所在的团队（级联删除成员关系和业务数据），再经 Auth 管理接口删账号。

    输入：迁移角色的 psycopg 连接串、本机 Auth 地址（``…/auth/v1``）、service role 请求头、
    本次测试创建的用户 ID（只有这些用户算“测试用户”）。

    两道保险（这段代码会删除整个团队）：
    1. 数据库和 Auth 地址都必须是本机栈，否则在连接之前就拒绝；连接经 ``local_stack``，
       PG*/代理环境变量改不了目标（规则见 local_stack 模块说明）；
    2. 要删的团队里只要有一个成员（含已移除的成员关系）不在 ``user_ids`` 里，
       就抛 ``CleanupRefused``，事务回滚，一个团队、一个账号都不删。
       检查和删除在同一个事务里，团队行先 ``FOR UPDATE`` 锁住，检查之后不会有新成员混进来。

    失败语义：团队已删、但某个账号删除失败时抛 httpx 错误或 ``CleanupRefused``（例如 Auth 返回
    3xx）；再次运行可以继续删剩下的账号，404 视为已删除。
    """
    # 先做不需要 supabase status 的纯检查，再建 HTTP 客户端（核对 API_URL），最后才连数据库：
    # Auth 地址不对时，一个团队都不能先删掉。
    require_local_dsn(admin_dsn)
    require_local_url(auth_url)
    ids = [UUID(user_id) for user_id in user_ids]
    if not ids:
        return
    with local_http_client(auth_url, admin_headers) as client:
        _delete_teams(admin_dsn, ids)
        for user_id in user_ids:
            response = client.delete("/admin/users/" + user_id)
            if response.status_code != 404:
                response.raise_for_status()


def _delete_teams(admin_dsn: str, ids: list[UUID]) -> None:
    """在一个事务里锁住、检查并删除这些账号所在的团队；混有名单外成员时整体回滚。"""
    with connect_local(admin_dsn) as conn, conn.transaction():
        teams = [
            row[0]
            for row in conn.execute(
                "SELECT id FROM app.teams WHERE id IN (SELECT team_id FROM app.team_members "
                "WHERE user_id = ANY(%s)) ORDER BY id FOR UPDATE",
                [ids],
            )
        ]
        outsiders = conn.execute(
            "SELECT DISTINCT team_id, user_id FROM app.team_members "
            "WHERE team_id = ANY(%s) AND NOT (user_id = ANY(%s)) ORDER BY team_id, user_id",
            [teams, ids],
        ).fetchall()
        if outsiders:
            listed = ", ".join(f"团队 {team} 的成员 {user}" for team, user in outsiders)
            raise CleanupRefused(
                f"团队里有不是本次测试创建的成员，拒绝清理，未删除任何数据：{listed}"
            )
        conn.execute("DELETE FROM app.teams WHERE id = ANY(%s)", [teams])


class LocalAuth:
    """本机 Supabase Auth：创建已确认邮箱的测试账号并登录取 token。

    客户端经 ``local_http_client``：地址必须是本机栈的 API_URL，不读代理环境变量，不跟随重定向；
    不满足时构造就抛 ``CleanupRefused``（原来是 assert，``python -O`` 下会被跳过）。
    """

    def __init__(self, settings):
        status = stack_status()
        self.settings = settings
        self.client = local_http_client(
            settings.supabase_url.rstrip("/") + "/auth/v1", {"apikey": status["ANON_KEY"]}
        )
        self.admin_headers = {
            "apikey": status["SERVICE_ROLE_KEY"],
            "Authorization": "Bearer " + status["SERVICE_ROLE_KEY"],
        }
        self.created: list[str] = []

    def create_user(self, label: str = "integration") -> dict:
        email = f"{label}-{uuid4().hex[:12]}@example.test"
        password = uuid4().hex + "Aa1!"
        response = self.client.post(
            "/admin/users",
            headers=self.admin_headers,
            json={"email": email, "password": password, "email_confirm": True},
        )
        response.raise_for_status()
        user_id = response.json()["id"]
        self.created.append(user_id)
        login = self.client.post(
            "/token?grant_type=password", json={"email": email, "password": password}
        )
        login.raise_for_status()
        return {
            "id": user_id,
            "email": email,
            "headers": {"Authorization": "Bearer " + login.json()["access_token"]},
        }

    def cleanup(self) -> None:
        """先删测试账号所在的团队（含已移除的成员关系），再删账号；规则见 delete_test_users。"""
        try:
            delete_test_users(
                admin_url(self.settings),
                self.settings.supabase_url.rstrip("/") + "/auth/v1",
                self.admin_headers,
                self.created,
            )
        finally:
            self.client.close()


@contextmanager
def as_user(settings, user_id: str | UUID | None):
    """以 app_runtime 打开一个事务并设置身份；退出时提交，异常时回滚。"""
    with connect_local(runtime_url(settings), row_factory=dict_row) as conn:
        with conn.transaction():
            if user_id is not None:
                conn.execute("SELECT set_config('app.user_id', %s, true)", [str(user_id)])
            yield conn


@contextmanager
def as_admin(settings):
    """迁移角色连接：只用于测试准备/断言（例如跨团队核对、改写时间），不经过 RLS。"""
    with connect_local(admin_url(settings), row_factory=dict_row) as conn:
        with conn.transaction():
            yield conn


def ensure_team(settings, user: dict) -> dict:
    """调用真实的 app.ensure_team()，把团队 ID、epoch 写回 user，并加上 epoch 请求头。"""
    with as_user(settings, user["id"]) as conn:
        conn.execute("SELECT app.ensure_team()")
        actor = conn.execute("SELECT * FROM app.load_actor()").fetchone()
    refresh(user, actor)
    return user


def refresh(user: dict, actor: dict) -> None:
    user["team_id"] = str(actor["team_id"]) if actor["team_id"] else None
    user["epoch"] = str(actor["membership_epoch"]) if actor["membership_epoch"] else None
    user["headers"] = {
        **{k: v for k, v in user["headers"].items() if k != "X-Membership-Epoch"},
        **({"X-Membership-Epoch": user["epoch"]} if user["epoch"] else {}),
    }


def reload_actor(settings, user: dict) -> dict:
    with as_user(settings, user["id"]) as conn:
        actor = conn.execute("SELECT * FROM app.load_actor()").fetchone()
    refresh(user, actor)
    return actor


def new_token() -> tuple[str, bytes]:
    token = secrets.token_urlsafe(32)
    return token, hashlib.sha256(token.encode()).digest()


def invite(settings, admin: dict) -> bytes:
    """管理员生成邀请链接；返回令牌哈希（明文只在服务器返回给管理员一次，测试不需要）。"""
    _, digest = new_token()
    with as_user(settings, admin["id"]) as conn:
        conn.execute("SELECT * FROM app.create_invite(%s)", [digest])
    return digest


def accept(settings, user: dict, digest: bytes, no_business_data: bool = True) -> dict:
    """接受邀请：prepare（加锁）→ commit；返回 prepare 的两个维度。"""
    with as_user(settings, user["id"]) as conn:
        state = conn.execute("SELECT * FROM app.accept_invite_prepare(%s)", [digest]).fetchone()
        conn.execute("SELECT app.accept_invite_commit(%s, %s)", [digest, no_business_data])
    reload_actor(settings, user)
    return state


def join(settings, admin: dict, member: dict) -> None:
    accept(settings, member, invite(settings, admin))


class World:
    """ADR 0014 第 12 节的测试数据：团队 A（管理员 a1、成员 a2、a3）、团队 B（管理员 b1）、
    以及刚注册、还没有团队的 c。a2、a3 通过真实的邀请函数加入 A。"""

    def __init__(self, settings):
        self.settings = settings
        self.auth = LocalAuth(settings)
        self.a1, self.a2, self.a3, self.b1, self.c = (
            self.auth.create_user(label) for label in ("a1", "a2", "a3", "b1", "c")
        )
        for user in (self.a1, self.b1, self.a2, self.a3):
            ensure_team(settings, user)
        for user in (self.a2, self.a3):
            join(settings, self.a1, user)

    def sql(self, user: dict | None):
        return as_user(self.settings, user["id"] if user else None)


class Api:
    """TestClient 的薄封装：断言状态码并返回 JSON，便于在测试里逐条写权限期望。

    EA-05：AI 整理在后台执行器里进行。构造时把执行器的等待时间缩成 0（规则里的秒数不变）；
    ``drain`` 等执行器把手上的运行（含执行中新登记的下一批、自动重试）都做完。
    """

    def __init__(self, client):
        self.client = client
        processing = getattr(client.app.state, "processing", None)
        if processing is not None:
            processing.time_scale = 0

    def __call__(self, method: str, path: str, user: dict, json=None, status: int = 200):
        json = with_ids(method, path, json)
        response = self.client.request(method, "/api/v1" + path, headers=user["headers"], json=json)
        assert response.status_code == status, (method, path, response.text)
        if response.status_code == 204 or not response.content:
            return None
        if response.headers.get("content-type", "").startswith("application/json"):
            return response.json()
        return response.content

    def exhibition(self, user, name="团队展会"):
        return self("POST", "/exhibitions", user, {"name": name}, 201)

    def lead(self, user, exhibition_id):
        return self(
            "POST",
            f"/exhibitions/{exhibition_id}/leads",
            user,
            {"client_lead_id": str(uuid4())},
            201,
        )

    def message(self, user, conversation_id, content="John 需要 500 个", **extra):
        return self(
            "POST",
            f"/conversations/{conversation_id}/messages",
            user,
            {"client_message_id": str(uuid4()), "content": content, **extra},
            201,
        )

    def review(self, user, message, target, lead_id=None, status=202, **extra):
        """提交核对后的文字（EA-07）：替代已删除的 ``/messages/{id}/resolve``。"""
        return self("POST", REVIEW, user, review_body(message, target, lead_id, **extra), status)

    def drain(self) -> None:
        self.client.portal.call(self.client.app.state.processing.drain)

    def process(self, user, message_id):
        """EA-05：提交记录时服务器已登记整理。等后台做完，返回最近一次覆盖这条记录的运行。

        用 ``user`` 的身份读（受 RLS 约束），所以跨团队时读不到、返回 None。
        """
        self.drain()
        return self.run_for(user, message_id)

    def run_for(self, user, message_id) -> dict | None:
        async def latest():
            from app.modules.leads.infrastructure.repository import SqlLeadUnitOfWork

            unit = SqlLeadUnitOfWork(self.client.app.state.session_factory, UUID(user["id"]))
            async with unit() as repo:
                rows = await repo.rows(
                    """SELECT * FROM app.processing_runs WHERE team_id=:team
                       AND (message_id=:id OR jsonb_exists(
                            context_snapshot->'input_message_ids', CAST(:id AS text)))
                       ORDER BY finished_at DESC NULLS FIRST, started_at DESC LIMIT 1""",
                    id=str(message_id),
                )
                return rows[0] if rows else None

        run = self.client.portal.call(latest)
        return {**run, "id": str(run["id"])} if run else None

    def retry(self, user, lead_id, attempt_id=None, status=202):
        """手动“重新整理”（POST /leads/{id}/process），返回 {"run", "processing"}。"""
        return self(
            "POST",
            f"/leads/{lead_id}/process",
            user,
            {"attempt_id": str(attempt_id or uuid4())},
            status,
        )


def sqlstate(error: BaseException) -> str | None:
    return getattr(error, "sqlstate", None)

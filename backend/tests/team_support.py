"""数据库集成测试的团队辅助函数：真实 Auth 账号、真实 app_runtime 连接、真实 definer 函数。

- ``LocalAuth``：通过本地 Supabase Auth 管理接口创建/登录/删除测试账号（只允许本机地址）。
- ``runtime_url``/``admin_url``：把后端配置里的连接串转成 psycopg 同步连接串。
  runtime 是受 RLS 约束的 ``app_runtime``；admin 是迁移角色，只用于测试准备和清理
  （例如改写 recorded_at、删除测试团队），绝不在被测代码路径里使用。
- ``as_user``：在一个事务里设置 ``app.user_id``，与应用的短事务方式相同。

清理顺序：``team_members.user_id → auth.users`` 是 RESTRICT，所以先用迁移角色删除测试账号
所在的团队（级联删除全部业务数据），再删除账号（ADR 0014 第 11 节）。这一步由
``delete_test_users`` 完成；后端集成测试（``LocalAuth.cleanup``）和浏览器 e2e
（``tests/cleanup_test_users.py``，由 apps/web/tests 调用）共用它，不另写一套。
"""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import subprocess
from contextlib import contextmanager
from ipaddress import ip_address
from pathlib import Path
from urllib.parse import urlparse
from uuid import UUID, uuid4

import httpx
import psycopg
from psycopg.conninfo import conninfo_to_dict
from psycopg.rows import dict_row
from submission_ids import with_ids

ROOT = Path(__file__).resolve().parents[2]
LOCAL_HOSTS = ("127.0.0.1", "localhost")


def local_supabase_status() -> dict[str, str]:
    """读取本地 Supabase CLI 状态（含本地密钥，只在内存中使用）。

    TEST_SUPABASE_WORKDIR 指向 scripts/test-integration.py 生成的独立测试栈；
    未设置时沿用仓库根目录的开发栈。CLI 文件名按平台选择，使 CI（Linux）也能运行。
    """
    name = "supabase.cmd" if os.name == "nt" else "supabase"
    command = [os.getenv("SUPABASE_CLI") or str(ROOT / "node_modules/.bin" / name)]
    command += ["status", "-o", "json"]
    if workdir := os.getenv("TEST_SUPABASE_WORKDIR"):
        command += ["--workdir", workdir]
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=True)
    return json.loads(result.stdout[result.stdout.index("{") :])


def runtime_url(settings) -> str:
    return settings.database_url.get_secret_value().replace(
        "postgresql+asyncpg://", "postgresql://", 1
    )


def admin_url(settings) -> str:
    return settings.migration_database_url.get_secret_value().replace(
        "postgresql+psycopg://", "postgresql://", 1
    )


class CleanupRefused(RuntimeError):
    """清理被安全检查拒绝：目标不是本机，或要删的团队里有不是本次测试创建的成员。什么都没删。"""


def require_local(url: str, what: str) -> None:
    """只允许本机 HTTP 地址（Auth）。删除整个团队的代码绝不能指向云端或别人的服务。"""
    host = urlparse(url).hostname
    if host not in LOCAL_HOSTS:
        raise CleanupRefused(f"{what} 不是本机地址（{host!r}），拒绝清理。")


def require_local_dsn(dsn: str) -> None:
    """数据库连接串必须只连本机，按 psycopg（libpq）自己解析出的结果判断，而不是看 URL 的主机部分。

    为什么：``postgresql://u@127.0.0.1/db?host=db.example.com`` 的 URL 主机是 127.0.0.1，
    但 libpq 实际连的是查询参数里的 host；``?hostaddr=10.0.0.5`` 也会让连接绕过 host
    （QA EA-QA-10）。
    规则（全部满足才放行）：
    - 不能用 ``service``（连接参数来自服务文件，看不到）；
    - 必须显式给出 host 或 hostaddr：缺省时 libpq 会取 PGHOST/PGHOSTADDR 环境变量
      或平台默认值，不可控；
    - host 可以有多个（逗号分隔），每一个都必须是 127.0.0.1/localhost/::1
      或 Unix 套接字目录（以 / 开头，只能在本机）；
    - hostaddr 的每一个都必须是回环地址。
    """
    try:
        params = conninfo_to_dict(dsn)
    except psycopg.ProgrammingError as error:
        raise CleanupRefused(f"数据库连接串无法解析，拒绝清理：{error}") from error
    if params.get("service"):
        raise CleanupRefused("数据库连接串使用了 service，无法确认是本机，拒绝清理。")
    hosts, addrs = params.get("host"), params.get("hostaddr")
    if not hosts and not addrs:
        raise CleanupRefused("数据库连接串没有写明 host，无法确认是本机，拒绝清理。")
    for host in (hosts or "").split(",") if hosts else []:
        if host not in LOCAL_HOSTS and host != "::1" and not host.startswith("/"):
            raise CleanupRefused(f"数据库不是本机地址（{host!r}），拒绝清理。")
    for addr in (addrs or "").split(",") if addrs else []:
        try:
            loopback = ip_address(addr).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            raise CleanupRefused(f"数据库 hostaddr 不是本机地址（{addr!r}），拒绝清理。")


def delete_test_users(
    admin_dsn: str, auth_url: str, admin_headers: dict[str, str], user_ids: list[str]
) -> None:
    """删除本次测试创建的账号。

    先删它们所在的团队（级联删除成员关系和业务数据），再经 Auth 管理接口删账号。

    输入：迁移角色的 psycopg 连接串、本机 Auth 地址（``…/auth/v1``）、service role 请求头、
    本次测试创建的用户 ID（只有这些用户算“测试用户”）。

    两道保险（这段代码会删除整个团队）：
    1. 数据库和 Auth 地址都必须是本机，否则在连接之前就拒绝（数据库按 libpq 解析结果判断，
       见 ``require_local_dsn``）；
    2. 要删的团队里只要有一个成员（含已移除的成员关系）不在 ``user_ids`` 里，
       就抛 ``CleanupRefused``，事务回滚，一个团队、一个账号都不删。
       检查和删除在同一个事务里，团队行先 ``FOR UPDATE`` 锁住，检查之后不会有新成员混进来。

    失败语义：团队已删、但某个账号删除失败时抛 httpx 错误（再次运行可以继续删剩下的账号，
    404 视为已删除）。
    """
    require_local_dsn(admin_dsn)
    require_local(auth_url, "Auth")
    ids = [UUID(user_id) for user_id in user_ids]
    if not ids:
        return
    with psycopg.connect(admin_dsn) as conn, conn.transaction():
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
    with httpx.Client(base_url=auth_url.rstrip("/"), headers=admin_headers) as client:
        for user_id in user_ids:
            response = client.delete("/admin/users/" + user_id)
            if response.status_code != 404:
                response.raise_for_status()


class LocalAuth:
    """本机 Supabase Auth：创建已确认邮箱的测试账号并登录取 token。"""

    def __init__(self, settings):
        assert urlparse(settings.supabase_url).hostname in LOCAL_HOSTS
        status = local_supabase_status()
        assert status["API_URL"].rstrip("/") == settings.supabase_url.rstrip("/")
        self.settings = settings
        self.client = httpx.Client(
            base_url=settings.supabase_url + "/auth/v1", headers={"apikey": status["ANON_KEY"]}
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
    with psycopg.connect(runtime_url(settings), row_factory=dict_row) as conn:
        with conn.transaction():
            if user_id is not None:
                conn.execute("SELECT set_config('app.user_id', %s, true)", [str(user_id)])
            yield conn


@contextmanager
def as_admin(settings):
    """迁移角色连接：只用于测试准备/断言（例如跨团队核对、改写时间），不经过 RLS。"""
    with psycopg.connect(admin_url(settings), row_factory=dict_row) as conn:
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

"""检查一个 Supabase 项目的 Data API（/rest/v1、/graphql/v1）已经关闭（EA-SEC-03）。

用法（仓库根目录；云端项目上线前必做，见 deploy/README.md“Supabase 准备”）::

    uv run --project backend python scripts/check-data-api-off.py --url https://<项目>.supabase.co --key <publishable key>

输入：项目地址和 publishable key（公开值，前端也在用；
sb_secret_ 开头的 key 和旧式 service_role JWT 会被拒绝）。
副作用：只发读取请求和一次对不存在函数的调用，不改任何数据；不读代理环境变量，不跟随重定向。
每个请求都打印状态码和回应正文的前 300 个字符（不打印 key）。
退出码：0 已关闭；1 还开着（still on）或无法判断（cannot tell），输出里写明是哪一种；2 参数错误。

判断规则（上线前的关口，所以“没看到开着的证据”不等于“已关闭”）：
- 已关闭：回应与 OFF_ANSWERS 里某个实际见过的回应完全一致。全部探测请求都是这样才退出 0；
- 还开着：2xx，或带 PostgREST 自己的错误码。数据库权限已撤销（迁移 tb0004），
  Data API 开着时也只会回 401/404，有错误码说明请求仍然到了 PostgREST；
- 无法判断：其余一切，例如没有错误码的 401（云端 key 写错时可能这样）、3xx、HTML 错误页、连不上。

/auth/v1/settings 只用来确认这个地址是能连上的 Supabase 项目；它不检查 key 对不对。
云端关闭后的回应还没有人见过，第一次在云端运行可能得到 cannot tell，处理步骤见 deploy/README.md。

.NET 类比：相当于部署后跑的一个小型 HttpClient 冒烟程序，用退出码告诉流水线结果。
"""

from __future__ import annotations

import argparse
import base64
import json
import re
import sys

import httpx

AUTH_PATH = "/auth/v1/settings"
PROBES = (
    ("GET", "/rest/v1/"),
    ("GET", "/rest/v1/alembic_version"),
    ("POST", "/rest/v1/rpc/ea_sec_03_probe"),
    ("GET", "/graphql/v1"),
    ("POST", "/graphql/v1"),
)
# 已知的“这里没有 Data API”回应：（状态码，JSON 正文）。只加实际见过的回应，并注明来源。
OFF_ANSWERS = (
    # 本地栈，Supabase CLI 2.117.0，[api] enabled = false，2026-12-25 实测：PostgREST 容器不存在。
    (503, {"message": "name resolution failed"}),
)
STILL_ON = "still on"
CANNOT_TELL = "cannot tell"
# PostgREST 自己的错误（PGRST…）或它转发的 PostgreSQL SQLSTATE（五位大写字母或数字，如 42501）。
POSTGREST_CODE = re.compile(r"PGRST.*|[0-9A-Z]{5}")


def is_privileged_key(key: str) -> bool:
    """是否为高权限 key：``sb_secret_`` 开头，或 payload 的 role 是 service_role 的旧式 JWT。

    只解码、不验签：这里是防止误用，不是认证。解不开的 key 返回 False，由后面的 Auth 请求判断对错。
    """
    if key.startswith("sb_secret_"):
        return True
    parts = key.split(".")
    if len(parts) != 3:
        return False
    try:
        # JWT 的 base64url 不带填充，解码前补上。
        payload = json.loads(base64.urlsafe_b64decode(parts[1] + "=" * (-len(parts[1]) % 4)))
    except ValueError:  # 含 binascii.Error、UnicodeDecodeError、JSONDecodeError
        return False
    return isinstance(payload, dict) and payload.get("role") == "service_role"


def json_body(response: httpx.Response) -> object:
    """回应正文解析成 JSON；不是 JSON 时返回 None。"""
    try:
        return response.json()
    except ValueError:
        return None


def judge(response: httpx.Response) -> tuple[str, str] | None:
    """判断一个探测回应：已关闭返回 None，否则返回（STILL_ON 或 CANNOT_TELL，原因）。"""
    if response.is_success:
        return STILL_ON, f"HTTP {response.status_code}"
    body = json_body(response)
    code = body.get("code") if isinstance(body, dict) else None
    if isinstance(code, str) and POSTGREST_CODE.fullmatch(code):
        return STILL_ON, f"PostgREST answered ({code})"
    if (response.status_code, body) in OFF_ANSWERS:
        return None
    return CANNOT_TELL, f"HTTP {response.status_code} is not a known 'off' answer"


def find_problems(
    url: str, key: str, transport: httpx.BaseTransport | None = None
) -> list[tuple[str, str]]:
    """发出全部请求并打印每个回应，返回（结论，说明）列表；空列表表示 Data API 已关闭。

    一个请求失败不影响其余请求：输出要够判断用。``transport`` 供测试替换。
    """
    problems = []
    with httpx.Client(
        base_url=url.rstrip("/"),
        headers={"apikey": key},
        timeout=30,
        trust_env=False,
        transport=transport,
    ) as client:
        for method, path in (("GET", AUTH_PATH), *PROBES):
            body = {"query": "{__typename}"} if path == "/graphql/v1" else {}
            try:
                response = client.request(method, path, json=body if method == "POST" else None)
            except httpx.HTTPError as error:
                print(f"{method} {path}: {type(error).__name__}")
                problems.append((CANNOT_TELL, f"{method} {path}: {type(error).__name__}"))
                continue
            # ascii()：正文是外部内容，转义换行、控制字符和控制台编码不支持的字符。
            print(f"{method} {path}: HTTP {response.status_code} {ascii(response.text[:300])}")
            if path == AUTH_PATH:
                problem = None
                if response.status_code != 200:
                    problem = CANNOT_TELL, f"HTTP {response.status_code}, expected 200 (wrong URL?)"
            else:
                problem = judge(response)
            if problem:
                problems.append((problem[0], f"{method} {path}: {problem[1]}"))
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--url", required=True, help="项目地址，例如 https://<项目>.supabase.co")
    parser.add_argument("--key", required=True, help="publishable key（不是 secret key）")
    args = parser.parse_args(argv)
    if is_privileged_key(args.key):
        print("Refusing a secret or service_role key; use the publishable key.")
        return 2
    problems = find_problems(args.url, args.key)
    if problems:
        if any(verdict == STILL_ON for verdict, _ in problems):
            print("FAIL: the Data API is still on.")
        else:
            print("FAIL: cannot tell whether the Data API is off.")
            print("Send this output back for review (deploy/README.md); do not skip the check.")
        print("\n".join(f"  {verdict}: {detail}" for verdict, detail in problems))
        return 1
    print("OK: the Data API is off and Auth answers.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

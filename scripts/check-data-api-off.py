"""检查一个 Supabase 项目的 Data API（/rest/v1、/graphql/v1）已经关闭（EA-SEC-03）。

用法（仓库根目录；云端项目上线前必做，见 deploy/README.md“Supabase 准备”）::

    uv run --project backend python scripts/check-data-api-off.py --url https://<项目>.supabase.co --key <publishable key>

输入：项目地址和 publishable key（公开值，前端也在用；
sb_secret_ 开头的 key 和旧式 service_role JWT 会被拒绝）。
副作用：只发读取请求和一次对不存在函数的调用，不改任何数据；不读代理环境变量，不跟随重定向。
退出码：0 已关闭；1 还开着，或地址/key 不对、连不上而无法判断；2 参数错误。

为什么不能只看“不是 2xx”：
- 地址或 key 写错时所有请求也都失败，所以先要求 /auth/v1/settings 返回 200；
- 数据库权限已撤销（迁移 tb0004），Data API 开着时也只会回 401/404。因此看到 PostgREST 自己的
  错误码（PGRST 开头，或五位 SQLSTATE）也判为还开着：说明请求仍然到了 PostgREST。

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


def error_code(response: httpx.Response) -> str | None:
    """错误 JSON 里 PostgREST 格式的 ``code``；没有或不是 PostgREST 的错误码时返回 None。"""
    try:
        body = response.json()
    except ValueError:
        return None
    code = body.get("code") if isinstance(body, dict) else None
    return code if isinstance(code, str) and POSTGREST_CODE.fullmatch(code) else None


def find_problems(url: str, key: str, transport: httpx.BaseTransport | None = None) -> list[str]:
    """发出全部探测请求，返回问题列表；空列表表示 Data API 已关闭。``transport`` 供测试替换。"""
    problems = []
    with httpx.Client(
        base_url=url.rstrip("/"),
        headers={"apikey": key},
        timeout=30,
        trust_env=False,
        transport=transport,
    ) as client:
        try:
            auth = client.get(AUTH_PATH).status_code
            if auth != 200:
                return [f"GET {AUTH_PATH}: HTTP {auth}, expected 200 (wrong URL or key?)"]
            for method, path in PROBES:
                body = {"query": "{__typename}"} if path == "/graphql/v1" else {}
                response = client.request(method, path, json=body if method == "POST" else None)
                code = error_code(response)
                print(f"{method} {path}: HTTP {response.status_code} {code or ''}".rstrip())
                if response.is_success:
                    problems.append(f"{method} {path}: HTTP {response.status_code}")
                elif code:
                    problems.append(f"{method} {path}: PostgREST is still serving ({code})")
        except httpx.HTTPError as error:
            problems.append(f"request failed, cannot tell: {type(error).__name__}")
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
        print("FAIL: the Data API is not confirmed off:")
        print("\n".join("  " + problem for problem in problems))
        return 1
    print("OK: the Data API is off and Auth answers.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

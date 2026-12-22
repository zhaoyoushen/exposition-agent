"""后端 Python 依赖漏洞审计：有 Critical 漏洞时失败。

用法（仓库根目录，需要 uv）::

    uv run --no-project python scripts/audit_python_deps.py            # 默认审计 backend/requirements.lock
    uv run --no-project python scripts/audit_python_deps.py --fail-on high

流程：
1. 用 ``uvx pip-audit``（固定版本）按锁文件审计，``--no-deps --disable-pip`` 只解析锁文件，
   不安装任何包；输出 JSON。
2. pip-audit 本身不给严重级别，因此对每个漏洞 ID 及其别名查询 OSV（api.osv.dev），
   读取 GitHub 审核的级别（CRITICAL/HIGH/MODERATE/LOW）。只发送公开的漏洞 ID。
3. 达到 ``--fail-on`` 级别（默认 critical）时退出码 1；查不到级别的记为 UNKNOWN，在输出末尾
   单独列出，不导致失败（例如 orjson 部分漏洞在 OSV 只有 PYSEC 条目、没有级别）。
4. OSV 网络错误（非 404）时失败：无法证明没有 Critical，就不能报告通过。

.NET 类比：相当于 ``dotnet list package --vulnerable``，但需要自己补严重级别。
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PIP_AUDIT = "pip-audit==2.10.1"
LEVELS = ["LOW", "MODERATE", "HIGH", "CRITICAL"]


def run_pip_audit(requirements: Path) -> list[dict]:
    """返回有漏洞的依赖列表；pip-audit 发现漏洞时退出码为 1，这里按 JSON 判断。"""
    result = subprocess.run(
        ["uvx", PIP_AUDIT, "-r", str(requirements), "--disable-pip", "--no-deps"]
        + ["-f", "json", "--progress-spinner", "off"],
        capture_output=True,
        text=True,
        check=False,
    )
    try:
        report = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError(
            "pip-audit failed: " + result.stderr.strip()[-1000:]
        ) from error
    return [dep for dep in report["dependencies"] if dep.get("vulns")]


def osv_severity(vuln_id: str) -> str | None:
    """查询单个 ID 的 GitHub 审核级别；404 返回 None，其他网络错误向上抛出。"""
    try:
        with urllib.request.urlopen(
            f"https://api.osv.dev/v1/vulns/{vuln_id}", timeout=20
        ) as r:
            data = json.load(r)
    except urllib.error.HTTPError as error:
        if error.code == 404:
            return None
        raise
    level = (data.get("database_specific") or {}).get("severity")
    return level.upper() if isinstance(level, str) and level.upper() in LEVELS else None


def classify(vuln: dict) -> str:
    """按 ID 和别名依次查询，取第一个有级别的结果（GHSA 条目通常带级别）。"""
    ids = [vuln["id"], *vuln.get("aliases", [])]
    ids.sort(key=lambda value: not value.startswith("GHSA-"))
    for vuln_id in ids:
        level = osv_severity(vuln_id)
        if level:
            return level
    return "UNKNOWN"


def main() -> int:
    parser = argparse.ArgumentParser(description="pip-audit with severity gate")
    parser.add_argument(
        "--requirements", default=str(ROOT / "backend/requirements.lock")
    )
    parser.add_argument(
        "--fail-on", default="critical", choices=[x.lower() for x in LEVELS]
    )
    args = parser.parse_args()
    threshold = LEVELS.index(args.fail_on.upper())

    counts: dict[str, int] = {}
    blocking = []
    unknown: list[str] = []
    for dep in run_pip_audit(Path(args.requirements)):
        seen = set()
        for vuln in dep["vulns"]:
            if vuln["id"] in seen:  # pip-audit 偶尔对同一 ID 输出两次
                continue
            seen.add(vuln["id"])
            level = classify(vuln)
            counts[level] = counts.get(level, 0) + 1
            fixes = ", ".join(vuln.get("fix_versions") or []) or "no fix"
            line = (
                f"{level:8} {dep['name']} {dep['version']} {vuln['id']} (fix: {fixes})"
            )
            if level == "UNKNOWN":
                unknown.append(line)
                continue
            print(line)
            if LEVELS.index(level) >= threshold:
                blocking.append(line)
    if unknown:
        # 单独列出，便于人工判断；查不到级别不能证明是 Critical，因此不导致失败。
        print("Unrated (UNKNOWN severity, reported only, does not fail):")
        print("\n".join("  " + line for line in unknown))
    summary = ", ".join(f"{k}={v}" for k, v in sorted(counts.items())) or "none"
    print(f"Python dependency vulnerabilities: {summary}")
    if blocking:
        print(
            f"FAIL: {len(blocking)} vulnerabilities at or above {args.fail_on.upper()}"
        )
        return 1
    print(f"OK: no vulnerabilities at or above {args.fail_on.upper()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

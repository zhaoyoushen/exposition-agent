"""依赖审计不能把查不到严重级别的漏洞藏起来（第 36 项；实现在 PR #10，这里补上测试）。

``scripts/audit_python_deps.py`` 先用 pip-audit 找出有漏洞的依赖，再向 OSV 查严重级别。
OSV 没有给级别的漏洞记为 UNKNOWN：必须在输出里逐条列出并计入汇总，但不让审计失败
（不知道级别不等于 Critical）。这里把 pip-audit 和 OSV 换成替身，不访问网络。
"""

import sys

import audit_python_deps as audit
import pytest

LEVELS = {"GHSA-crit-0001": "CRITICAL", "GHSA-high-0002": "HIGH"}


def vuln(vuln_id: str, *aliases: str, fix: str | None = None) -> dict:
    return {"id": vuln_id, "aliases": list(aliases), "fix_versions": [fix] if fix else []}


def run_audit(monkeypatch, capsys, dependencies: list[dict], *args: str) -> tuple[int, str]:
    monkeypatch.setattr(audit, "run_pip_audit", lambda requirements: dependencies)
    monkeypatch.setattr(audit, "osv_severity", LEVELS.get)
    monkeypatch.setattr(sys, "argv", ["audit_python_deps.py", *args])
    code = audit.main()
    return code, capsys.readouterr().out


def test_unknown_severity_is_listed_and_counted_but_does_not_fail(monkeypatch, capsys):
    dependencies = [
        {
            "name": "examplepkg",
            "version": "1.0.0",
            "vulns": [vuln("PYSEC-0000-1", "CVE-0000-1"), vuln("PYSEC-0000-2", fix="1.0.1")],
        },
        {"name": "otherpkg", "version": "2.0.0", "vulns": [vuln("GHSA-high-0002")]},
    ]
    code, out = run_audit(monkeypatch, capsys, dependencies)
    assert code == 0
    lines = out.splitlines()
    header = lines.index("Unrated (UNKNOWN severity, reported only, does not fail):")
    assert lines[header + 1 : header + 3] == [
        "  UNKNOWN  examplepkg 1.0.0 PYSEC-0000-1 (fix: no fix)",
        "  UNKNOWN  examplepkg 1.0.0 PYSEC-0000-2 (fix: 1.0.1)",
    ]
    assert "Python dependency vulnerabilities: HIGH=1, UNKNOWN=2" in lines
    assert lines[-1] == "OK: no vulnerabilities at or above CRITICAL"


def test_known_critical_still_fails_next_to_unknown_ones(monkeypatch, capsys):
    dependencies = [
        {
            "name": "examplepkg",
            "version": "1.0.0",
            # 级别从别名里的 GHSA 条目取。
            "vulns": [vuln("PYSEC-0000-3", "GHSA-crit-0001"), vuln("PYSEC-0000-4")],
        }
    ]
    code, out = run_audit(monkeypatch, capsys, dependencies)
    assert code == 1
    assert "CRITICAL examplepkg 1.0.0 PYSEC-0000-3 (fix: no fix)" in out
    assert "  UNKNOWN  examplepkg 1.0.0 PYSEC-0000-4 (fix: no fix)" in out
    assert "FAIL: 1 vulnerabilities at or above CRITICAL" in out


def test_an_osv_outage_fails_instead_of_reporting_unknown(monkeypatch, capsys):
    """OSV 出错时不能把漏洞记成 UNKNOWN 然后通过：没法证明没有 Critical。"""

    def outage(vuln_id: str):
        raise OSError("osv unavailable")

    monkeypatch.setattr(
        audit,
        "run_pip_audit",
        lambda requirements: [
            {"name": "examplepkg", "version": "1.0.0", "vulns": [vuln("PYSEC-0000-5")]}
        ],
    )
    monkeypatch.setattr(audit, "osv_severity", outage)
    monkeypatch.setattr(sys, "argv", ["audit_python_deps.py"])
    with pytest.raises(OSError):
        audit.main()

"""scripts/test-integration.py 的端口段选择（第 67 项，PR #12 的后续）。不需要数据库和 Docker。

背景：测试栈的端口段按目录路径的哈希从 20 段里选，两个目录可能落到同一段（实际发生过：
两个目录都落到 57100），那一段也可能被别的程序占用。以前要等 ``supabase start`` 报端口占用，
再手工加 ``--port-base``。现在：没写 ``--port-base`` 时自动换到下一个空闲段并说明；
写了而那一段被占用时不换段，直接说明哪些端口被占用。

``choose_port_base`` 的“哪些端口被占用”是参数，这里用假的占用表；``busy_ports`` 本身用真实的
本机套接字测一次（绑在 127.0.0.1 上的临时端口，不联网）。
"""

from __future__ import annotations

import importlib.util
import socket
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]


def load_runner():
    """按路径加载带连字符的脚本（不能直接 import）。"""
    spec = importlib.util.spec_from_file_location(
        "test_integration", REPO / "scripts/test-integration.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


runner = load_runner()


def busy_table(table: dict[int, list[int]]):
    """假的占用表：{端口基数: [被占用的端口]}，没列出的段是空闲的。"""
    return lambda base: table.get(base, [])


def test_default_block_is_used_when_free():
    assert runner.choose_port_base(None, running=None, busy=busy_table({}), default=57100) == (
        57100,
        None,
    )


def test_busy_default_block_moves_to_the_next_free_one_and_says_so():
    """两个目录都落到 57100：后来的那个换到下一个空闲段（57200 也被占用，绕回 55300）。"""
    busy = busy_table({57100: [57121, 57122], 57200: [57224]})
    base, notice = runner.choose_port_base(None, running=None, busy=busy, default=57100)
    assert base == 55300
    assert "57100" in notice and "57121, 57122" in notice and "55300" in notice


def test_explicit_busy_block_is_refused_with_the_busy_ports():
    """写了 --port-base 就不自动换段：说明哪些端口被占用、怎么办。"""
    with pytest.raises(runner.PortBlockUnavailable) as error:
        runner.choose_port_base(
            56400, running=None, busy=busy_table({56400: [56424]}), default=57100
        )
    message = str(error.value)
    assert "--port-base 56400" in message and "56424" in message and "omit --port-base" in message


def test_explicit_free_block_is_used_as_is():
    busy = busy_table({57100: [57122]})
    assert runner.choose_port_base(56400, running=None, busy=busy, default=57100) == (56400, None)


def test_all_blocks_busy_is_a_clear_error():
    busy = busy_table({base: [base + 22] for base in runner.ALLOWED_PORT_BASES})
    with pytest.raises(runner.PortBlockUnavailable, match="All 20 test port blocks"):
        runner.choose_port_base(None, running=None, busy=busy, default=57100)


def test_own_running_stack_is_reused_and_its_ports_do_not_count_as_busy():
    """上次用了 --keep：端口是本目录的测试栈自己占着的，沿用它所在的段（即使不是默认段）。"""
    busy = busy_table({55300: list(range(55320, 55330))})
    assert runner.choose_port_base(None, running=55300, busy=busy, default=57100) == (55300, None)
    assert runner.choose_port_base(55300, running=55300, busy=busy, default=57100) == (55300, None)


def test_explicit_block_different_from_the_running_stack_is_refused():
    with pytest.raises(runner.PortBlockUnavailable) as error:
        runner.choose_port_base(56000, running=55300, busy=busy_table({}), default=57100)
    assert "already running on port block 55300" in str(error.value)


@pytest.mark.parametrize("listening", [True, False])
def test_busy_ports_reports_a_port_that_is_really_in_use(monkeypatch, listening):
    """真实套接字：占住一个端口（在监听，或只绑定没监听），busy_ports 只报它；放开后整段空闲。"""
    monkeypatch.setattr(runner, "PORT_OFFSETS", (0,))
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as holder:
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            holder.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        # 只绑本机回环地址（QA EA-QA-38）：绑 0.0.0.0 会在局域网地址上也开监听，
        # Windows 上每次跑测试都可能弹防火墙提示。回环地址上的占用同样查得出来。
        holder.bind(("127.0.0.1", 0))
        if listening:
            holder.listen(1)
        port = holder.getsockname()[1]
        assert runner.busy_ports(port) == [port]
    assert runner.busy_ports(port) == []


def test_default_block_comes_from_the_allowed_list():
    assert runner.DEFAULT_PORT_BASE in runner.ALLOWED_PORT_BASES
    assert runner.PORT_OFFSETS == tuple(range(20, 30))

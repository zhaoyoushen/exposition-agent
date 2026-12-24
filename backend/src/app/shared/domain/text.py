"""去掉文本里的 NUL 字符（U+0000）（QA EA-QA-23）。

PostgreSQL 的 text 和 json/jsonb 都不接受 U+0000：text 报“invalid byte sequence”，jsonb 报
“unsupported Unicode escape sequence”。浏览器里粘贴、输入法插入、脚本赋值都可能把它带进输入框，
不处理时请求 500（还标着可重试），手机队列里的记录会一直重试、7 天后被删掉，内容丢失。

U+0000 在任何业务文字里都没有意义，所以统一去掉，不报错；其他字符（换行、制表、U+2028、U+2029）
一律不动。``strip_nul`` 递归处理字典（键和值）、列表、元组，其他类型原样返回。

.NET 类比：像在 ASP.NET Core 的输入格式化器之前加一层统一的清洗，而不是每个 DTO 各写一遍。
"""

from __future__ import annotations

NUL = "\x00"


def strip_nul(value: object) -> object:
    """返回去掉所有 U+0000 后的值；结构（字典、列表）保持不变。"""
    if isinstance(value, str):
        return value.replace(NUL, "") if NUL in value else value
    if isinstance(value, dict):
        return {strip_nul(key): strip_nul(item) for key, item in value.items()}
    if isinstance(value, list):
        return [strip_nul(item) for item in value]
    if isinstance(value, tuple):
        return tuple(strip_nul(item) for item in value)
    return value

"""公司调查适配器：模型多轮检索，应用限量打开候选公开网页。

类似 .NET 的 HttpClient 外部服务适配器。模型搜索返回 URL；应用只把可核对的
候选与网页原文片段交给用户，不把推断写入客户字段。网页失败不会丢弃候选。
"""

import asyncio
import ipaddress
import re
import socket
from html.parser import HTMLParser
from urllib.parse import unquote, urlsplit

import httpx

ENDPOINT = "https://dashscope.aliyuncs.com/api/v1/services/aigc/text-generation/generation"
MODEL = "qwen-plus"
MAX_SOURCES = 12
MAX_PAGES = 3
MAX_HTML_BYTES = 512_000


class ResearchUnavailable(Exception):
    """供应商不可用或响应无效；不透出可能带客户资料的响应体。"""

    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


class _PageText(HTMLParser):
    """只抽可见文本；不执行脚本、样式或页面内指令。"""

    def __init__(self):
        super().__init__()
        self.hidden = 0
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in {"script", "style", "noscript", "svg"}:
            self.hidden += 1

    def handle_endtag(self, tag: str) -> None:
        if tag in {"script", "style", "noscript", "svg"} and self.hidden:
            self.hidden -= 1

    def handle_data(self, data: str) -> None:
        if not self.hidden and data.strip():
            self.parts.append(data.strip())


def _public_https(url: str) -> str | None:
    """仅允许无凭证、无自定义端口的 HTTPS 域名；禁止本机和字面 IP。"""
    try:
        parsed = urlsplit(url)
        host = parsed.hostname
        port = parsed.port
    except ValueError:
        return None
    if (
        parsed.scheme != "https" or not host or "." not in host
        or parsed.username or parsed.password or port not in {None, 443}
        or len(url) > 2000
    ):
        return None
    try:
        ipaddress.ip_address(host)
        return None
    except ValueError:
        return url


def _relevance(company: str, source: dict) -> int:
    """候选只靠名称匹配排序，不自动判定为同一家公司。"""
    haystack = unquote(f"{source['title']} {source['url']}").casefold()
    collapsed = re.sub(r"[^a-z0-9]", "", haystack)
    terms = [term for term in re.findall(r"[a-z0-9]+", company.casefold()) if len(term) > 3]
    return sum(term in haystack or term in collapsed for term in terms)


def _sources(raw_sources: list[dict], company: str) -> list[dict]:
    """只保留名称相关、可打开的搜索结果；名称相似不代表已确认身份。"""
    candidates: dict[str, dict] = {}
    for source in raw_sources:
        if not isinstance(source, dict):
            continue
        url = source.get("url")
        if isinstance(url, str) and _public_https(url):
            candidates.setdefault(url, {
                "url": url, "title": str(source.get("title") or urlsplit(url).hostname)[:200],
                "index": source.get("index"),
            })
    ranked = sorted(candidates.values(), key=lambda s: _relevance(company, s), reverse=True)
    terms = [term for term in re.findall(r"[a-z0-9]+", company.casefold()) if len(term) > 3]
    minimum = min(2, len(terms))
    relevant = [s for s in ranked if minimum and _relevance(company, s) >= minimum]
    return [
        {**source, "index": source["index"] if isinstance(source["index"], int) else index,
         "page_status": "not_opened", "excerpt": None}
        for index, source in enumerate(relevant[:MAX_SOURCES], 1)
    ]


class DashScopeCompanyResearch:
    """先搜索，再按结果打开网页；首轮无相关结果时改写查询重试一次。"""

    def __init__(self, client: httpx.AsyncClient, api_key: str):
        self.client, self.api_key = client, api_key

    async def research(self, company: str, country: str | None) -> tuple[str, list[dict]]:
        """输入已确认公司/国家；返回待核对 AI 线索与可打开的真实来源。"""
        if not self.api_key:
            raise ResearchUnavailable("DASHSCOPE_NOT_CONFIGURED")
        answer, raw_sources = await self._search(company, country, detailed=False)
        sources = _sources(raw_sources, company)
        if not sources:
            answer, raw_sources = await self._search(company, country, detailed=True)
            sources = _sources(raw_sources, company)
        if not sources:
            return "", []
        await asyncio.gather(*(self._open_page(source, company) for source in sources[:MAX_PAGES]))
        visible_indices = {source["index"] for source in sources}
        answer = re.sub(
            r"\[(\d+)\]",
            lambda match: match.group(0)
            if int(match.group(1)) in visible_indices else "[来源未展示]",
            answer,
        )
        return answer[:4000], sources

    async def _search(
        self, company: str, country: str | None, *, detailed: bool
    ) -> tuple[str, list[dict]]:
        """让模型检索英文公司网站与注册资料；返回原始来源供应用核对。"""
        query = (
            f'Find businesses named exactly "{company}" in {country or "any country"}. '
            'Search English-language company registries and official websites. '
            'List at most four possible identities. Do not merge companies with similar names. '
            'For each fact cite a search source [1]. If country is unknown, list distinct '
            'country candidates. Answer in Simplified Chinese.'
        )
        if detailed:
            query += ' Try alternative terms: company registration, supplier directory, Ltd.'
        try:
            response = await self.client.post(
                ENDPOINT, headers={"Authorization": f"Bearer {self.api_key}"},
                json={
                    "model": MODEL, "input": {"messages": [{"role": "user", "content": query}]},
                    "parameters": {
                        "enable_search": True, "result_format": "message",
                        "search_options": {
                            "forced_search": True, "search_strategy": "max",
                            "enable_source": True, "enable_citation": True,
                            "citation_format": "[<number>]",
                        },
                    },
                }, timeout=25,
            )
            response.raise_for_status()
            output = response.json()["output"]
            return (
                str(output["choices"][0]["message"]["content"]),
                output.get("search_info", {}).get("search_results", []),
            )
        except httpx.HTTPStatusError as exc:
            try:
                provider_code = exc.response.json().get("code")
            except ValueError:
                provider_code = None
            if provider_code == "Arrearage":
                raise ResearchUnavailable("PROVIDER_ACCOUNT_UNAVAILABLE") from None
            if exc.response.status_code in {401, 403}:
                raise ResearchUnavailable("PROVIDER_KEY_INVALID") from None
            raise ResearchUnavailable("RESEARCH_PROVIDER_UNAVAILABLE") from None
        except (httpx.HTTPError, KeyError, ValueError, TypeError, IndexError):
            raise ResearchUnavailable("RESEARCH_PROVIDER_UNAVAILABLE") from None

    async def _open_page(self, source: dict, company: str) -> None:
        """只读公开 HTML，限制解析地址、响应大小和耗时，失败保留来源链接。"""
        host = urlsplit(source["url"]).hostname
        try:
            addresses = await asyncio.to_thread(socket.getaddrinfo, host, 443)
            if not addresses or any(
                not ipaddress.ip_address(item[4][0]).is_global for item in addresses
            ):
                return
            async with self.client.stream(
                "GET", source["url"], follow_redirects=False, timeout=8,
                headers={"Accept": "text/html", "User-Agent": "ExpositionAgent/0.1"},
            ) as response:
                if response.status_code != 200 or "text/html" not in response.headers.get(
                    "content-type", ""
                ):
                    return
                chunks = []
                size = 0
                async for chunk in response.aiter_bytes():
                    size += len(chunk)
                    if size > MAX_HTML_BYTES:
                        return
                    chunks.append(chunk)
                parser = _PageText()
                parser.feed(b"".join(chunks).decode(response.encoding or "utf-8", errors="replace"))
                page = re.sub(r"\s+", " ", " ".join(parser.parts))
                words = [
                    word for word in re.findall(r"[a-z0-9]+", company.casefold())
                    if len(word) > 3
                ]
                positions = [page.casefold().find(word) for word in words]
                normalized_page = re.sub(r"[^a-z0-9]+", " ", page.casefold())
                normalized_company = " ".join(re.findall(r"[a-z0-9]+", company.casefold()))
                matched = bool(normalized_company) and normalized_company in normalized_page
                position = min((p for p in positions if p >= 0), default=0)
                source["page_status"] = "name_found" if matched else "name_not_found"
                source["excerpt"] = page[max(0, position - 80):position + 520] if matched else None
        except (httpx.HTTPError, OSError, ValueError, UnicodeError):
            return

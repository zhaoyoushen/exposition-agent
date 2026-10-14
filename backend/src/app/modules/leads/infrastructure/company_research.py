"""百炼联网搜索适配器：只把公开来源和带来源编号的摘要交给用例。

类似 .NET 中封装 HttpClient 的外部服务适配器。模型负责提出线索，应用负责
检查来源链接和引用编号；网页内容可能错误，不能写回已确认客户字段。
"""

import re
from urllib.parse import urlsplit

import httpx

ENDPOINT = "https://dashscope.aliyuncs.com/api/v1/services/aigc/text-generation/generation"
MODEL = "qwen-plus"
_CITATION = re.compile(r"\[(?:ref_)?(\d+)\]")


class ResearchUnavailable(Exception):
    """供应商不可用或响应无效；不携带可能包含客户数据的原始异常。"""


def verified_summary(answer: str, sources: list[dict]) -> str:
    """仅保留有返回来源编号的句段，避免无出处的模型推断混进事实摘要。"""
    indices = {source["index"] for source in sources}
    lines = []
    for line in answer.splitlines():
        cited = {int(value) for value in _CITATION.findall(line)}
        if cited and cited <= indices:
            lines.append(line.strip())
    return "\n".join(lines)[:4000]


class DashScopeCompanyResearch:
    """单次强制联网搜索；输入仅公司名和国家，输出摘要及来源，无自动重试。"""

    def __init__(self, client: httpx.AsyncClient, api_key: str):
        self.client, self.api_key = client, api_key

    async def research(self, company: str, country: str | None) -> tuple[str, list[dict]]:
        """请求百炼搜索；失败抛安全异常，调用方保留已存在的客户资料。"""
        if not self.api_key:
            raise ResearchUnavailable("DASHSCOPE_NOT_CONFIGURED")
        prompt = (
            "调查以下公司的公开信息，供展会销售人员人工核对。"
            "先判断是否有同名公司；无法区分时明确说明，不能拼接不同公司资料。"
            "只写可从搜索结果核实的官网、主营业务、国家/城市和可能与采购相关的公开信息。"
            "每条事实单独成行并带来源编号 [1]；没有证据的内容不要写。"
            "不要判断公司可靠性、采购意愿或客户优先级。\n"
            f"公司名称：{company}\n国家：{country or '未知'}"
        )
        try:
            response = await self.client.post(
                ENDPOINT,
                headers={"Authorization": f"Bearer {self.api_key}"},
                json={
                    "model": MODEL,
                    "input": {"messages": [{"role": "user", "content": prompt}]},
                    "parameters": {
                        "enable_search": True,
                        "result_format": "message",
                        "search_options": {
                            "forced_search": True,
                            "enable_source": True,
                            "enable_citation": True,
                            "citation_format": "[<number>]",
                        },
                    },
                },
                timeout=45,
            )
            response.raise_for_status()
            body = response.json()
            output = body["output"]
            answer = output["choices"][0]["message"]["content"]
            raw_sources = output.get("search_info", {}).get("search_results", [])
        except (httpx.HTTPError, KeyError, IndexError, TypeError, ValueError):
            raise ResearchUnavailable("RESEARCH_PROVIDER_UNAVAILABLE") from None
        sources = []
        for item in (raw_sources if isinstance(raw_sources, list) else [])[:20]:
            if not isinstance(item, dict):
                continue
            url, index = item.get("url"), item.get("index")
            if not isinstance(url, str) or not isinstance(index, int):
                continue
            try:
                parsed = urlsplit(url)
            except ValueError:
                continue
            if (
                parsed.scheme != "https" or not parsed.hostname
                or parsed.username or parsed.password
            ):
                continue
            sources.append({
                "index": index,
                "title": str(item.get("title") or parsed.hostname)[:200],
                "url": url[:2000],
            })
        return verified_summary(str(answer), sources), sources

"""数据去向：录音和文字会发给谁（EA-17 验收 8，架构师 Q21）。

``GET /me`` 返回 ``data_flow``，前端据此选“数据去向说明”的写法，所以说明总和服务器的实际配置一致
（前端拿不到服务器的环境变量）。这里是**唯一**一张“服务商 → 去向”的表：

- ``recipient``：``own_server``（本应用自己的服务器）或 ``third_party``（别的公司）；
- ``name``：服务商的名字，前端原样填进说明；``own_server`` 时为空；
- ``outside_mainland_china``：服务商在中国大陆以外时为 True（说明里要写“内容会传到境外”）。

前端只按 ``recipient`` 和 ``outside_mainland_china`` 选写法，不按服务商名字分支。
表里没有的值按“第三方、在境外、名字用原始值”处理（最保守）；单元测试断言配置接受的每个
服务商在表里都有一行，否则失败（``tests/test_data_flow.py``）。

改 ``STT_PROVIDER`` 或 ``AI_PROVIDER`` 时，这里和数据去向说明的文字要一起核对（运行说明见
``backend/.env.example``）。

.NET 类比：相当于一个只读的静态字典加一个纯函数映射，不需要依赖注入。
"""

from __future__ import annotations

from typing import Literal, TypedDict

Recipient = Literal["own_server", "third_party"]


class Destination(TypedDict):
    recipient: Recipient
    name: str
    outside_mainland_china: bool


#: 转写服务（``Settings.stt_provider``）。
TRANSCRIPTION: dict[str, Destination] = {
    "local_whisper": {"recipient": "own_server", "name": "", "outside_mainland_china": False},
    "dashscope_fun_asr": {
        "recipient": "third_party",
        "name": "阿里云百炼",
        "outside_mainland_china": False,
    },
    # 生产环境不允许（enforce_startup_policies），只在开发和测试里出现。
    "groq": {"recipient": "third_party", "name": "Groq", "outside_mainland_china": True},
}

#: 文字整理服务（``Settings.ai_provider``）。百炼文字整理（PR #4）合并后在这里加一行。
EXTRACTION: dict[str, Destination] = {
    "ollama": {"recipient": "own_server", "name": "", "outside_mainland_china": False},
    "deepseek": {"recipient": "third_party", "name": "DeepSeek", "outside_mainland_china": False},
    "openrouter": {
        "recipient": "third_party",
        "name": "OpenRouter（会把文字转给它所路由到的模型厂商）",
        "outside_mainland_china": True,
    },
}

#: 名片识别（EA-09）。``disabled`` 不在表里：没有识别就没有去向，``data_flow.card`` 为 null，
#: 前端据此不显示“拍名片”。真实提供方（百炼）接入时在这里加一行，
#: 说明会自动换成“发给它”的写法。替身在本应用服务器上运行、不联网，按 own_server 写。
CARD_RECOGNITION: dict[str, Destination] = {
    "stub": {"recipient": "own_server", "name": "", "outside_mainland_china": False},
}


def destination(table: dict[str, Destination], provider: str) -> Destination:
    """查表；没有的服务商按最保守处理：第三方、在境外、名字用原始值。"""
    return table.get(
        provider, {"recipient": "third_party", "name": provider, "outside_mainland_china": True}
    )


def data_flow(
    stt_provider: str, ai_provider: str, card_provider: str = "disabled"
) -> dict[str, Destination | None]:
    return {
        "transcription": destination(TRANSCRIPTION, stt_provider),
        "extraction": destination(EXTRACTION, ai_provider),
        "card": None
        if card_provider == "disabled"
        else destination(CARD_RECOGNITION, card_provider),
    }

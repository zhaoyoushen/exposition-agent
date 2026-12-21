# 0015：百炼 qwen-flash 文本模型与 json_schema 结构化输出

- 日期：2026-12-21
- 状态：已采纳（代码与替身测试已完成；真实调用待验收）
- 扩展：[0010](0010-保留OpenRouter并增加DeepSeek与Ollama.md) 的供应商列表；不替代其“显式选择、不跨供应商回退”的决定。

## 背景

用户 2026-12-21 决定：开发阶段文字整理（客户线索结构化，以及后续英文邮件）使用阿里云百炼北京地域 `qwen-flash`，首要标准是成本最低；本阶段只使用虚构数据；默认转写仍为本地 Whisper small。项目已有百炼 `DASHSCOPE_API_KEY` 用于 Fun-ASR 转写。欧洲展会可能需要切换到新加坡地域（R7），因此地址不能写死。

## 备选方案

1. 通过 OpenRouter 调用 Qwen：复用现有严格结构化输出，但多一层转售与计费，延迟与价格不如直连，且无法使用已开通的百炼账户。
2. 百炼 DashScope 原生协议：需另写请求/响应格式，和现有 OpenAI 兼容适配器无法复用。
3. 百炼 OpenAI 兼容模式 + `response_format=json_schema`（strict）：与 DeepSeek 同为 Chat Completions 格式，可抽出公共基类；服务端按 schema 约束输出。

## 决定与理由

采用方案 3。新增 `AI_PROVIDER=dashscope`，适配器 `DashScopeAdapter`：

- 端点 `{DASHSCOPE_BASE_URL}/chat/completions`，默认北京 `https://dashscope.aliyuncs.com/compatible-mode/v1`；配置只允许 HTTPS、无凭证/查询参数，避免密钥被发往非预期地址。新加坡地域需改地址并使用该地域的 Key。
- `EXTRACTION_MODEL` 为空时默认 `qwen-flash`；其余供应商仍要求显式模型。
- 请求 `response_format={"type":"json_schema","json_schema":{"name":<schema 标题>,"strict":true,"schema":<Pydantic schema>}}`，并显式 `enable_thinking=false`（json_schema 要求非思考模式）。服务端约束只减少格式错误，最终以本地 Pydantic 校验和共享有限修复为准。
- 复用 `DASHSCOPE_API_KEY`，不新增密钥变量。
- 与 DeepSeek 共用新的 `OpenAICompatibleAdapter`（鉴权、POST、choices/usage 解析）；超时、重试、错误映射完全沿用 `JsonModelAdapter` 与 `structured`。

## 代价与影响

- 阿里云文档对 `qwen-flash` 是否支持 json_schema 的描述版本间不一致；若服务端拒绝（400），当前会表现为 `PROVIDER_UNAVAILABLE` 且不重试，需要真实调用确认，必要时改为 `json_object`。
- 同一 Key 同时用于转写和文本；在百炼控制台无法按用途拆分额度，费用需按模型查看。
- 文字内容会发送到阿里云；本阶段只用虚构数据。
- 英文邮件功能尚未实现，本 ADR 只决定其将使用的供应商。

## 实施与关联

- 代码：`backend/src/app/modules/leads/infrastructure/{openai_compatible.py,dashscope.py,deepseek.py,model_factory.py}`、`backend/src/app/shared/infrastructure/config.py`。
- 测试：`backend/tests/test_dashscope_text.py`、`backend/tests/test_model_adapters.py`。
- 文档：[技术方案](../技术方案与后端架构_V0.1.md)、[学习笔记 09](../学习笔记/09_模型供应商切换与本地Ollama.md)、[开发记录](../开发记录.md)。

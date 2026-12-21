# 模型供应商切换与本地 Ollama

2026-09-14：保留 OpenRouter，新增 DeepSeek 官网与 Ollama。三者同时实现文字提取和历史摘要；转写仍使用独立 Groq 配置。适配器实现不等于事实质量验收通过。

## 1. 在哪里填写配置

修改已有 `backend/.env`，不要覆盖数据库/Auth 等其他配置，不把密钥写进 `.env.example`。真实 `.env` 和派生 `.tools/compose.env` 均被 Git 忽略。供应商与模型名称要成对修改；没有自动跨供应商回退。

DeepSeek 官网直连：

```dotenv
AI_PROVIDER=deepseek
DEEPSEEK_API_KEY=在本地填写官网密钥
EXTRACTION_MODEL=deepseek-flash
SUMMARY_MODEL=
```

百炼（阿里云 DashScope）OpenAI 兼容模式，2026-12-21 起为开发阶段首选（成本最低）：

```dotenv
AI_PROVIDER=dashscope
DASHSCOPE_API_KEY=在本地填写北京地域百炼密钥（与转写共用）
DASHSCOPE_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
EXTRACTION_MODEL=qwen-flash
SUMMARY_MODEL=
```

`EXTRACTION_MODEL` 留空也会使用 `qwen-flash`。欧洲展会如需新加坡地域，把地址改为 `https://dashscope-intl.aliyuncs.com/compatible-mode/v1`，并换成新加坡地域的 Key（两个地域的 Key 不通用）。地址必须是 HTTPS 兼容模式根地址，不要带 `/chat/completions`。

Ollama 使用本机已安装的模型，无需 API Key：

```dotenv
AI_PROVIDER=ollama
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_NUM_CTX=16384
EXTRACTION_MODEL=deepseek-r1:7b
SUMMARY_MODEL=
```

模型必须已出现在 `ollama list` 中，应用不会自动下载或升级。`OLLAMA_BASE_URL` 是服务根地址，不要加 `/api` 或 `/v1`，也不能带密码/查询参数。此适配器面向用户管理的 Ollama 服务，不接 Ollama Cloud 账户。

保留 OpenRouter：

```dotenv
AI_PROVIDER=openrouter
OPENROUTER_API_KEY=在本地填写OpenRouter密钥
EXTRACTION_MODEL=deepseek/deepseek-v4.1-flash
SUMMARY_MODEL=
```

上面的 OpenRouter 模型 ID 在 2026-09-14 列表中存在，但本项目尚未执行该付费模型验收；使用前需有相应额度。`openrouter/free` 是另一免费入口，会选择不同模型，不适合作为固定质量基准。`deepseek/deepseek-flash` 不是本次查询中有效的 OpenRouter ID。

`AI_PROVIDER` 默认 `openrouter`，保证旧部署仍使用原适配器；`SUMMARY_MODEL` 为空时复用提取模型，非空时也必须属于当前供应商。切换供应商时应同时清空或修改旧摘要模型。保留在环境文件里的未选中供应商密钥不会发送给当前供应商。

## 2. 如何应用和验证

宿主机启动的 Python API：修改后重启后端。根目录本地 Compose：

```powershell
python scripts/configure-compose.py
docker compose --env-file .tools/compose.env up -d --build --wait api
```

脚本把本机回环 Ollama 地址转为 `host.docker.internal`，并写入被忽略的派生配置。Docker 内的 `127.0.0.1` 指容器自身。宿主机 Ollama 必须能被 Docker Desktop 访问；若连接失败，先核对监听地址与 Windows 防火墙，只允许所需本地/Docker 网络，不将无认证服务暴露公网。脚本不会改变 Ollama 监听设置。远程受信地址保持原值，生产 Compose 不自动启动 Ollama。

在 `backend` 目录执行，不修改 `.env` 的一次性测试：

```powershell
python examples/evaluate_extraction.py
python examples/evaluate_extraction.py --run --provider ollama --model deepseek-r1:7b --limit 1 --output ../.tools/ollama-first.json
python examples/evaluate_extraction.py --run --provider deepseek --model deepseek-flash --limit 1 --output ../.tools/deepseek-first.json
python examples/evaluate_extraction.py --run --provider dashscope --limit 1 --output ../.tools/qwen-flash-first.json
```

第一条只校验 32 条样例；后两条真实执行，DeepSeek 会消耗官网额度。`.tools` 父目录需存在，每次报告文件名必须不同。`--provider` 和 `--model` 只覆盖此次命令，应用仍按环境配置启动。报告包含供应商、实际模型、字段差异、token、耗时；`passed` 只表示列出的自动断言通过，不等于全部事实或端到端验收通过。

## 3. 代码与 .NET 类比

从 `model_factory.create_models` 开始，类似在 .NET `Program.cs` 根据 Options 选择 DI 实现。业务端口仍是 `LeadExtractor` / `HistorySummarizer`，没有增加数据库或 HTTP API 分支。工厂只创建对象，不调用模型。两个新适配器各自同时支持提取和摘要，工厂按各自模型 ID 创建独立实例。

执行路径：

1. 用例提供 `ExtractionInput` / `SummaryInput`，包含当前客户的原文、时间、基线和已组装上下文。
2. `ChatPromptTemplate` 输出 `ChatPromptValue`；系统规则与 JSON 数据分开，schema 通过模板变量插入，避免花括号被当成占位符。
3. `RunnableLambda` 包装异步 HTTP 函数；只有 `await chain.ainvoke(...)` 才调用供应商。可以借助 C# 异步委托理解，但 Runnable 还定义了统一组合与执行接口，并非两者完全等价。
4. DeepSeek 使用 `json_object`，完整 schema 写进提示词；这不意味着服务端保证所有字段合法。Ollama 用原生 `/api/chat` 的 schema 格式；本机 0.34.0 无法编译原始字段语法，生成侧去掉长度、日期格式及描述，完整契约仍用于提示词和后端校验。
5. `structured.invoke_extraction` 统一做 Pydantic 校验、相对日期处理及有限修复。增量结果复用已有 `merge_changes`：未声明字段保持基线，明确声明的 null 才清空。摘要复用单次调用及失败回退规则。

百炼与 DeepSeek 都是 OpenAI 兼容的 Chat Completions，因此共用 `openai_compatible.OpenAICompatibleAdapter`：父类负责 Bearer 鉴权、POST 和 `choices/usage` 解析，子类只提供 `endpoint` 与 `request_body`。这类似 .NET 抽象基类的模板方法；差异是 Python 没有 `abstract` 关键字强制子类实现，这里用父类 `raise NotImplementedError` 约定并由测试覆盖。百炼使用 `response_format=json_schema`（`strict: true`）把 Pydantic 生成的 schema 交给服务端约束，比 DeepSeek 的 `json_object` 更强，但仍不替代本地校验；json_schema 需要非思考模式，所以请求显式 `enable_thinking=false`。

没有为了这些 HTTP 格式新增 SDK 依赖。OpenRouter 保留原来的专用 SDK 和严格结构化输出，只把解析/重试代码抽到公共模块，原有契约测试继续覆盖。

## 4. 失败、预算与本机限制

- 提取每次 HTTP 最多 30 秒，最多三次网络尝试、一次结构修复，总预算仍 75 秒。401、400、404 不盲重试；429/临时 5xx/网络超时有限重试。摘要一次 HTTP 最多 15 秒，仍处于原有 20 秒摘要阶段预算内。
- 不记录供应商原始响应/密钥，不跟随 HTTP 重定向；DeepSeek 密钥只发往固定 `https://api.deepseek.com/chat/completions`。取消不会被当作普通错误重试。模型已开始计算时，客户端取消不保证供应商停止计算或不计费。
- Ollama 冷启动、显存不足或 CPU 分担可能超时；当前 6 GB 显存机器不承诺 7B 在预算内完成长上下文。`OLLAMA_NUM_CTX` 不是业务字符预算，设置更大也会增加内存占用；不依据一次短文测试保证所有历史都能装入模型窗口。
- 两个新适配器默认关闭思考模式；不从思考文本或 Markdown 代码块中猜测 JSON。输出截断会被拒绝，事实是否正确仍需核对。
- 切换不会重算已成功运行或已有摘要缓存。要比较供应商用独立回归报告；不要把复用结果误认为新模型已执行。

## 5. 参考

- [DeepSeek Chat Completions](https://api-docs.deepseek.com/api/create-chat-completion/)
- [DeepSeek 当前模型名](https://api-docs.deepseek.com/quick_start/pricing/)
- [Ollama Chat](https://docs.ollama.com/api/chat)
- [Ollama 结构化输出](https://docs.ollama.com/capabilities/structured-outputs)
- [ADR 0010](../adr/0010-保留OpenRouter并增加DeepSeek与Ollama.md)

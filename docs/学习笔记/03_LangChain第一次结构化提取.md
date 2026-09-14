# M2：第一次 LangChain 结构化提取

本次已实现代码和离线/本地流程测试。按用户要求，OpenRouter 密钥稍后配置，尚未验证真实模型结果。先读实际文件，之后可以用同一段实现运行真实示例。

## 阅读顺序

1. `backend/src/app/modules/leads/application/contracts.py`：固定的 `LeadFieldsV1`、输入快照、提取结果和 `LeadExtractor` 端口。
2. `infrastructure/prompts.py`：版本化系统规则，要求未知字段为 null，不猜测客户事实。
3. `infrastructure/extractor.py`：构建 LangChain 管道、调用模型、校验与有限重试。
4. `application/service.py`：先提交原文/运行状态，再调用模型，最后用新事务保存草稿。
5. `infrastructure/repository.py` 与 `presentation/router.py`：参数化 SQL、身份隔离、HTTP 契约和依赖装配。

## 类型如何流动

```text
ExtractionInput（当前用户背景 + 当前展会 + 一条原文及记录时间）
  → JSON 数据字符串
  → ChatPromptTemplate（system 规则 + human 数据）
  → ChatPromptValue / 消息列表
  → ChatOpenRouter.with_structured_output(LeadFieldsV1, json_schema, strict=True)
  → raw AIMessage + parsed LeadFieldsV1 / parsing_error
  → ExtractionResult（字段 + 实际返回模型标识 + token + 调用尝试次数）
  → 数据库中的 pending 草稿
  → 用户编辑和确认
```

`ChatPromptTemplate` 类似模板对象，但输出的是带角色的消息序列，而不只是拼接字符串。背景和原文放在 human 数据中；它们没有执行工具的能力，也不能修改授权。系统提示词可减少错误，无法保证模型永不编造，所以仍需人工确认。

`prompt | structured_model` 使用 LangChain 的 `Runnable` 组合：上一段的输出传给下一段。可类比 .NET 中组合函数或处理委托，但这里的 `|` 是 Python 类重载的运算符，不是启动后台线程。`await chain.ainvoke(...)` 才执行网络请求；构建 chain 本身不请求模型。[LangChain 官方集成说明](https://docs.langchain.com/oss/python/integrations/chat/openrouter)

## 固定格式为什么还要本地校验

`LeadFieldsV1` 的全部 17 个字段必须存在，允许值为 null，禁止额外字段。`str | None` 表示“字符串或空值”，没有默认值表示“字段必须传入”；它与 C# 的 nullable 属性并不自动具有相同的 JSON 必填语义。

JSON Schema 要求兼容供应商返回固定形状；`require_parameters=True` 要求路由支持所需参数。模型切换仍需回归验证，不保证任意模型都兼容。结构约束不能证明姓名、联系方式、数量和日期符合事实。[OpenRouter 结构化输出说明](https://openrouter.ai/docs/guides/features/structured-outputs)

Pydantic 将返回 JSON 校验为对象。格式失败最多要求重新输出一次；没有把原始错误或不可信模型文本直接拼进系统指令。数量/价格保留单位和限定词，不转换成容易丢失信息的数字。相对日期以消息的记录时间与展会时区解释，重试不改成重试当天。

## 有界重试与失败恢复

SDK 显式设置 `retry_config=None`，防止默认重试与业务重试叠加。业务最多三次 chain 调用，只重试网络故障、429 和 5xx；400/401 等配置问题直接失败。最多一次格式修复。一次模型处理总预算 75 秒，Next.js 代理 85 秒，浏览器 90 秒；较长 Retry-After 会结束本次处理，留给用户稍后重试。

原文通过独立 POST 先保存。`process` 的三段短事务是：登记 running → 释放数据库连接后调用模型 → 重新取得客户锁，保存 succeeded/failed。即使失败，原文和失败记录仍在。失败响应也是运行资源，以 `status` 和 `error_code` 表达，并非一律 HTTP 500。

进程崩溃可能留下 running；新尝试发现它已超过 120 秒时标记过期。旧调用即使晚到，也不能覆盖替代任务的结果。这是请求内处理加持久化恢复状态，目前没有后台队列或自动恢复执行。

`calls` 记录正常返回或适配器明确失败时的调用尝试数；应用总超时/进程中断时无法完整回收供应商用量，0/空用量不代表免费，最终计费以供应商记录为准。

## 幂等与确认

- 新建客户传 `client_lead_id`，前端重试复用它；提交原文传 `client_message_id`，相同标识/内容返回同一消息，不同内容返回 409。
- 处理传 `attempt_id`，同一标识重放返回已保存运行；失败后新的显式重试使用新标识，成功消息不重复调用模型。
- 草稿编辑携带 `revision`，过时编辑返回 409。确认携带草稿 `revision` 和客户 `base_version`，同一个事务更新确认数据、递增客户版本并关闭草稿。
- 对同一草稿重复确认不会重复递增版本。编辑已确认客户先创建新草稿，原确认版本继续用于 Excel，直到再次确认。

这和 EF Core 并发 token 的目的相似，但这里分别维护草稿版本和客户确认版本。所有写操作先锁同一客户行，显式保证锁顺序和确认事务边界。

## 运行真实示例

在被忽略的 `backend/.env` 填写 `OPENROUTER_API_KEY` 和 `EXTRACTION_MODEL`，后者是支持 JSON Schema 的 OpenRouter 模型 ID。提示词目前只支持 `PROMPT_VERSION=lead-extraction-v1`；改版本需同时新增实际模板，不能只改记录标签。

```powershell
Set-Location backend
python examples/01_structured_extraction.py
```

脚本直接复用实际业务适配器，以需求文档中的 John 文本为例：预期联系人 John、法国 Lyon、每款 500 个、起订量 300、负责人 Marie；没提供的公司和联系方式应为空。固定记录时间为 2026-09-12，所以“下周二”应解释为 2026-09-15。真实调用消耗额度；未配置时明确退出，不生成假结果。

真实模型验收样例在 `backend/tests/fixtures/extraction_cases.json`，目前 32 条虚构样例，尚未执行供应商回归。批量入口 `examples/evaluate_extraction.py` 默认离线校验，显式 `--run --output 新报告.json` 才调用供应商。输入为 EvaluationCase → ExtractionInput，网络调用仍在既有适配器的 ainvoke；输出 ExtractionResult 经实际 merge_changes 合并后与部分 expected 字段比较。它类似 .NET 测试中的数据驱动案例，但模型事实判断不能完全交给确定性断言：报告的人工核对状态始终待处理，需阅读输出与原文。详见[使用说明](../../backend/tests/fixtures/README.md)。

`test_lead_contracts.py` 使用真实 LangChain/SDK/解析器加 HTTP 替身；Playwright 的独立 workflow 配置使用 AI 端口替身。二者都不能代替真实模型质量验收。

M2 交付时只支持每客户一条原文。现在客户追加、changed_fields、上下文窗口和公共记录显式分配已实现，见[学习笔记 04](./04_客户上下文与增量更新.md)；自动摘要仍待实现。

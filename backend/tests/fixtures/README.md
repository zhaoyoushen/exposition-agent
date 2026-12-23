# 提取回归样例

`extraction_cases.json` 包含 32 条虚构文字样例（含 8 条增量修改），尚未完成整批真实模型验收；2026-09-14 OpenRouter 免费入口单条 John 样例返回结果但事实不符。默认记录时间为 2026-09-12 10:00 UTC、展会时区 Europe/Paris；样例可覆盖时间和时区，不能用执行测试当天。覆盖缺失值、注入、数量与币种限定、跨午夜/夏令时/跨年、明确清空和跨天更正。

expected 只列关键字段；checks 需人工核对限定词与事实。日期原话可包含“下周二之前”等完整短语，不以机械字符串匹配否定等价表达。每次切换模型记录模型 ID、提示词版本、结果和人工更正，不能用离线 HTTP 替身通过来替代事实验收。

在 backend 目录运行：

当前 CLI 读取 `AI_PROVIDER`（默认 openrouter）；`--provider openrouter|deepseek|ollama|dashscope` 可覆盖此次选择。各供应商配置说明见[笔记 09](../../../docs/学习笔记/09_模型供应商切换与本地Ollama.md)。DeepSeek 读取独立 `DEEPSEEK_API_KEY`；百炼读取 `DASHSCOPE_API_KEY` 与 `DASHSCOPE_BASE_URL`；Ollama 读取服务地址，无云端 Key。原有命令兼容 OpenRouter，报告新增 provider 字段。

```powershell
python examples/evaluate_extraction.py
python examples/evaluate_extraction.py --run --limit 2 --output evaluation-first.json
python examples/evaluate_extraction.py --run --model provider/model-id --output evaluation-model-a.json
```

第一条仅校验完整样例集；后两条消费真实模型额度，读取 `.env` 的 OPENROUTER_API_KEY 和 EXTRACTION_MODEL。`--model` 仅覆盖本轮模型，换第二个兼容模型时使用不同报告路径。输出文件必须不存在，父目录必须存在；建议先用 limit 检查配置。顺序调用，每条最多 75 秒，适配器内已有有限重试，不额外重试整个样例。异常中断后已写入结果仍保留，completed=false 表示未完成，不自动续跑。

报告保存样例快照、模型/提示词/schema 版本、输出、字段差异、调用次数、token 和耗时。虚构样例允许审阅完整输出；不要在该文件里填入真实客户隐私或秘密。失败/超时的供应商用量可能不完整，不能从空统计推断没有计费。

`passed` 只表示列出的 expected 严格匹配；`review_required` 表示仅有人工检查；`failed` 表示字段不符；`error` 表示调用失败。所有 manual_review 初始为 pending，需人工检查模型是否猜测、限定词、changed_fields 等。退出码 0 仅表示无自动失败（或离线校验成功），1 表示自动失败，2 表示参数/配置问题；不表示 M2/M5 验收通过。等价日期原话导致严格字符串不符时，应人工记录判定理由，不随意放宽其他字段。

增量样例用 baseline 构建独立业务快照，复用实际 `merge_changes`；这不是连续数据库会话或真实设备测试。`test_extraction_evaluation.py` 检查评分和失败语义；`test_lead_contracts.py` 验证固定 schema、真实 SDK/解析链、修复次数和 Excel 文本安全；`test_leads_integration.py` 验证数据库隔离、确认事务和原文恢复。M5 的 30 条真实连续录入、语音及噪声验收仍待执行。

# 0010：保留 OpenRouter 并增加 DeepSeek 与 Ollama

- 日期：2026-09-14
- 状态：已采纳；真实供应商质量与本地性能独立验收

## 背景

用户明确要求保留 OpenRouter，同时增加 DeepSeek 官网和本地 Ollama 适配器。现有提取和摘要专用 ChatOpenRouter，不能把官网 Key 直接放到 OpenRouter 配置，也不能只换模型名称访问本地服务。

## 备选方案

1. 全部继续经 OpenRouter：不满足官网直连与本机模型需求。
2. 把现有适配器替换为可任意改 base_url 的通用 SDK：接口相似但 JSON Schema、JSON mode、思考模式及错误协议不同，容易误发凭证或掩盖能力差异。
3. 保留 OpenRouter，新增两个有明确边界的适配器，共享提示词和业务输出校验。

## 决定与理由

采用方案 3。`AI_PROVIDER=openrouter|deepseek|ollama` 控制启动工厂，默认保留 OpenRouter；提取与摘要使用相同供应商，`SUMMARY_MODEL` 可覆盖摘要模型。DeepSeek 独立 `DEEPSEEK_API_KEY` 并固定官网 HTTPS 地址；Ollama 配置服务根地址与上下文窗口，不携带云端 Key。不自动跨供应商降级，不在前端暴露配置。

新适配器使用现有 httpx + LangChain RunnableLambda；DeepSeek 使用 JSON mode，Ollama 使用原生 schema 生成。复用实际字段/增量/摘要 schema、校验、日期与有限重试，HTTP 协议差异留在基础设施层。用例、确认事务、用户隔离及数据库迁移不变。

## 代价与影响

- 需要维护三种供应商契约测试；不保证任意模型兼容。
- JSON mode 不保证符合全部 schema，Ollama 本机版本的语法编译也需兼容处理；完整 Pydantic 校验不能删除。
- 保持既有 75 秒处理/20 秒摘要阶段预算，慢速本地模型可能超时，不能延长到超过数据库运行租约。
- 本地 Compose 将回环地址转为宿主机地址；Ollama 的安装、监听和设备性能不由 API 代管。
- 云端费用、模型质量、设备表现独立记录。已有摘要/成功运行不会随供应商切换自动重算。

## 关联文档

- [技术方案](../技术方案与后端架构_V0.1.md)
- [开发计划](../前后端开发计划_V0.1.md)
- [学习与运行说明](../学习笔记/09_模型供应商切换与本地Ollama.md)
- [开发记录](../开发记录.md)

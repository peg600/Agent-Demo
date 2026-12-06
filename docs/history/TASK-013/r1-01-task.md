# DeepSeek 服务切换

TASK-013 r1，受阻，2026-12-05。基线为 `69c690c` 及 TASK-012 r1 的工作区，引用架构 v12。上一轮记录已归档到 `history/TASK-012/r1-01-*`。

用户明确要求“完全停用openai，agent和ragflow都用deepseek”。Agent 模型改用 DeepSeek Responses API。RAGFlow 的对话模型采用 DeepSeek，DeepSeek 官方 API 没有文档化的文本 Embedding。需确认替代向量方案并补齐服务凭据，才能完成 RAGFlow 联调。现有项目使用 RAGFlow 检索接口，Embedding 在 RAGFlow 服务中配置。

## 验收

- Agent、路由、重排、评测及就绪检查读取 DeepSeek 服务端配置。生成输出通过 JSON Schema 请求和本地 Zod 校验。既有模型服务密钥不传给新端点。
- 用本地协议替身核对结构化响应和错误，运行完整业务回归。在凭据可用时另行记录真实调用证据。
- RAGFlow Chat 供应商及非 OpenAI 向量路径应有可执行的配置和验收说明。既有数据集和索引的变更以独立测试或获授权环境为准。

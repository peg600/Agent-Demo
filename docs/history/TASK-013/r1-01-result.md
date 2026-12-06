# DeepSeek 服务切换结果

TASK-013 r1，受阻，2026-12-05。基线为 `69c690c` 和既有 TASK-012 r1 工作区修改。上一轮交接见 `history/TASK-012/r1-01-*`。对话模型供应商依据 DEC-012。

## 已实施

- `apps/api/src/adapters/deepseek.ts` 通过 DeepSeek `POST /responses` 请求 JSON Schema 输出，提取完成的助手文本并通过现有 Zod 校验。保留超时、有限重试和脱敏追踪。默认使用 `deepseek-flash`。
- Agent 任务规划、混合消息分流、字段提取、知识回答、应用层重排、评测和就绪检查均读取 DeepSeek 配置。移除了 OpenAI 适配器及两个直接 SDK 依赖。旧 `OPENAI_*` 项不会触发请求。现有 `RERANK_MODE=openai` 兼容为应用层 DeepSeek 重排，建议改用 `model`。
- 浏览器验收协议替身已迁移至 DeepSeek Responses，模型与检索使用不同的测试凭据。业务测试经过真实 PostgreSQL、浏览器、Fastify 和 LangGraph，验证原有混合消息、重试和预约回执。
- 本地手册写明 RAGFlow v1.0.0 的原生 DeepSeek Chat 供应商与兼容模型。RAGFlow 的模型配置保存在自身服务内。

## 验证

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 164 项通过，覆盖 DeepSeek 请求协议、错误处理、就绪检查、追踪和无旧凭据回退 |
| `pnpm test:e2e` | 3 项 Chromium 测试通过，真实隔离 PostgreSQL，模型和检索调用使用本机替身 |
| `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` | 通过 |
| `pnpm deps:check`、`pnpm eval -- --validate`、`git diff --check` | 通过，评测数据集共 13 条 |

## 待完成

- 本机尚未配置 `DEEPSEEK_API_KEY`。官方 API 的模型权限、余额和实际 Schema 兼容性尚未验证。
- DeepSeek 官方 API 没有文档化的文本 Embedding。配置 RAGFlow 的 DeepSeek Chat 后，仍需确认独立的非 OpenAI Embedding 选型，再建数据集、校验索引并补 `RAGFLOW_API_KEY`、`RAGFLOW_DATASET_IDS` 和来源映射。RAGFlow 真实服务端配置未完成。没有改动开发数据库、索引或原有本机凭据。

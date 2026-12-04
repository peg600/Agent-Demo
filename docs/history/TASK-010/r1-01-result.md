# Langfuse 追踪与离线评估集实施结果

TASK-010 r1，待验收，2026-12-03。TASK-009 任务与结果已归档至 `history/TASK-009/r1-01-*`，保留原待验收状态。源码基线：工作区当前状态，未提交。

## 实际修改与行为

- `apps/api/src/adapters/tracing.ts`（新增）：懒加载 `LangfuseSpanProcessor` + `NodeTracerProvider`；`LANGFUSE_ENABLED=true` 且密钥齐全才启用，否则全部空操作。`traceRun` 以 `agent` 类型建立运行根，`conversationId` 作为 session，`runId/attempt/graphVersion` 写入 metadata；`recordOperation` 用显式 `startTime` 记录 generation/retriever/tool/chain 的耗时；`recordFailure` 记录模型失败；`flushTracing`/`shutdownTracing` 负责收尾。
- `adapters/openai.ts`：每次模型调用记录 `model.<schema>` generation（model、输入、finishReason、输出长度、usage），失败记录 ERROR span。
- `adapters/ragflow.ts`：`ragflow.retrieval` retriever span，记录问题、数据集数量、片段数与前 10 个 ID。
- `tools/knowledge.ts`、`tools/auctions.ts`：`tool.knowledge` chain 与 `tool.auction` tool span，记录候选/引用/场次数。
- `agent/form-engine.ts`：`form.apply`、`form.submit` span，只记录 requestId、版本与字段名，不记录字段值。
- `agent/worker.ts`：`agent.run` 根 trace 包裹图执行；`lease.lost`、`run.timeout` 事件；`stop()` 时 flush。
- `app.ts`：`onClose` 调用 `shutdownTracing()`。
- `evals/cases/core.json`（新增）：12 条用例，覆盖 knowledge、auction、multi、form、clarify、guardrail/robustness；fixtures 提供检索片段与拍场数据。
- `apps/api/evals/**`（新增）：数据集校验、内存版检索/拍场/表单替身、确定性断言、运行器、JSON/Markdown 报告。
- `package.json`（根与 `apps/api`）新增 `eval` 脚本；`.gitignore` 增加 `/evals/reports/`。
- `docs/observability.md`、`docs/evaluation.md`（新增）；`docs/architecture.md` 更新实现状态与追踪描述。

## 验证证据

| 检查 | 结果 |
| --- | --- |
| `pnpm eval -- --validate` | 未运行 |
| `pnpm typecheck` | 未运行 |
| `pnpm lint` | 未运行 |
| `pnpm test` | 未运行 |
| `pnpm build` | 未运行 |
| `pnpm format:check` | 未运行 |
| Langfuse 真实导出/脱敏 | 未运行 |

当前沙箱 `pwsh` 无法启动（`windows-acl workspace grant failed: SetNamedSecurityInfoW ... Win32 5`），所有命令均未执行。代码依据 `node_modules` 内 `@langfuse/* 6.1.1` 与 `@opentelemetry` 类型声明、现有代码风格编写，尚未经过编译器、测试或格式化验证。

## 方案差异与剩余问题

- 未新增依赖：`@langfuse/*`、`@opentelemetry/sdk-trace-node`、OTel exporter 已由现有 `package.json`/lockfile 提供。
- 埋点采用显式 `startTime` 的 observation，而不是把业务调用包进 `startActiveObservation` 回调，避免改动大段缩进；代价是工具失败没有逐条失败 span，仅模型调用显式记录失败。
- `propagateAttributes` 的 trace 级 metadata 不经 mask，因此只放非敏感值；内容脱敏依赖 SpanProcessor 的 `mask`。
- 评估集只做确定性断言，没有 LLM judge，也没有 scripted 假模型模式；无密钥时只能 `--validate`。表单用例只验证到 `waiting_input`，续填/确认/提交仍由 `form-engine.test.ts` 覆盖。
- 运行器位于 `apps/api/evals`，不在 `tsconfig` 的 `src/**` 内，`pnpm typecheck` 不会检查它；ESLint 与 Prettier 会覆盖 `apps/**`。
- 未执行 `pnpm format`，新增文件与改动行可能不满足 Prettier 输出，需在可用环境执行一次格式化。

## 未验证项

真实 Langfuse 导出、mask 效果、flush 行为；真实模型下 12 条用例的通过率与延迟；`evals` 运行器的首次执行；全部静态检查与测试。本地未配置 `LANGFUSE_ENABLED=true` 或密钥。

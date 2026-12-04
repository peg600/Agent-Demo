# Langfuse 追踪与离线评估集

TASK-010 r1，待验收，2026-12-03。实施基线：工作区当前状态（TASK-009 待验收）。关联 TASK-009、架构 9，交付架构 10、observability.md、evaluation.md。

用户授权：当前会话明确要求「把Langfuse补上，并写明是怎么用的，如何实现的，有哪些取舍。另外把评估集也补上」。

范围：

- 新增 `apps/api/src/adapters/tracing.ts`，以懒加载、默认关闭、失败降级的方式接入 Langfuse；埋点覆盖运行根、模型调用、RAGFlow 检索、知识/拍场工具、表单 apply/submit、租约丢失与运行超时；Worker 停止与 API 关闭时 flush/shutdown。
- 新增离线评估集 `evals/cases/core.json`（12 条）、运行器 `apps/api/evals/run.ts`、断言与假依赖，新增 `pnpm eval` 脚本与报告输出。
- 更新 architecture，新增 observability、evaluation 文档；`.gitignore` 忽略 `evals/reports`。
- 不修改数据库结构、HTTP/SSE 契约、模型供应商、Docker 配置，不新增依赖。

验收：

- `pnpm eval -- --validate` 通过，12 条用例结构合法；配置密钥后 `pnpm eval` 产出报告。
- `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`pnpm format:check` 通过。
- 配置 Langfuse 后可见 `agent.run` 及子 observation，脱敏生效；未配置时行为不变。
- 当前环境 shell 不可用（windows-acl grantWrite 失败），上述命令均未运行，状态为待验证。

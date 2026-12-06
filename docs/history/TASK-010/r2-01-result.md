# Langfuse 与客服评测修订结果

TASK-010 r2，待验收，2026-12-04。上一轮交接保存在 `history/TASK-010/r1-01-*`。本轮改动基于 `6be7bc7` 与已有的未提交工作区修改。

## 实际修改

- `apps/api/src/adapters/tracing.ts`、`openai.ts`、`ragflow.ts`、`apps/api/src/tools/{knowledge,auctions}.ts`、`apps/api/src/agent/{worker,form-engine}.ts` 将 Langfuse 限于运行元数据及固定错误状态。每次模型尝试只生成一条最终记录。工作流根追踪包含超时和租约丢失事件。省略 Langfuse 地址时使用本机端点。内存导出器测试位于 `apps/api/src/adapters/tracing.test.ts`。
- `apps/api/src/agent/ports.ts` 与 `form-engine.ts` 为评测提供实际开始的任务类型。事件数据库记录与 SSE 保持原字段。修正了追踪适配器重复声明和表单更新节点缺少返回语句两处直接影响本项验证的语法错误。
- `apps/api/evals/**`、`evals/cases/core.json` 以真实执行事件、实际答复和表单状态评分。数据集共 13 条，明确校验 15% 佣金、正确引用、日期过滤、表单补填和修改、同回执重放、确认前中止。关键用例需逐条通过。缺省检索统一使用空 fixture，避免本地评测受已配置知识库影响。
- `apps/api/src/repositories/form-repository.test.ts` 验证等待中的表单取消后关闭草稿、只产生一次取消事件，且失去租约的旧执行器无法创建预约。评测和仓储回归分别覆盖执行中止及取消语义。
- `apps/api/tsconfig.json` 和 `vitest.config.ts` 纳入评测代码和回归测试。运行条件及配置已更新至 `docs/local-development.md`，实现与验收方式已更新至 `docs/architecture.md`、`docs/observability.md`、`docs/evaluation.md`。

## 验证证据

| 检查 | 结果 |
| --- | --- |
| `pnpm eval -- --validate` | 通过，13 条用例结构有效 |
| `pnpm test` | 通过，17 个测试文件、121 个用例。包含 Langfuse SDK 内存导出、实际评测运行器和仓储测试 |
| `pnpm typecheck` | 通过，涵盖评测源码 |
| `pnpm lint`、`pnpm format:check` | 通过 |
| `pnpm build` | 通过，构建共享契约、API 和 Web |
| `git diff --check` | 通过 |
| 真实模型、RAGFlow、PostgreSQL、Langfuse 实例和浏览器联调 | 本轮未执行 |

## 待联调

根环境聊天模型名、RAGFlow 凭据和来源映射尚未准备齐全。Docker Desktop Linux 引擎在本次检查时不可连接，数据库迁移、种子和检查点状态待核实。自托管 Langfuse 仍需准备上游 Compose 文件和项目密钥。脚本化模型与模拟驱动验证了业务调用和导出内容，真实模型通过率、线上传输及 PostgreSQL 事务结果待联调。

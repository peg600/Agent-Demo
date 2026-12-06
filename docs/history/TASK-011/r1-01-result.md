# 单聊天框与咨询续填实施结果

TASK-011 r1，待验收，2026-12-05。开始修改前已提交基线 `69c690c`，沿用仓库最近提交的署名。上一轮记录保存在 `history/TASK-010/r2-01-*`。

## 实际修改

- `apps/api/src/agent/chat-message-router.ts` 和会话消息路由在已有待填写表单时识别补填、独立提问、混合和含糊请求。模型只收到本条文本与缺项名称。采用原文校验和明确动作保护，联系同意、提交和取消由已有显式操作处理。
- `apps/api/src/repositories/conversation-repository.ts` 按 `clientMessageId` 保存一次原话。混合消息复用旧表单 run，在同一事务接受结构化续填和保存待回答的问题。仓储重新检查会话归属、中断 ID、版本与活动任务。已接受的重复消息沿用原动作。首次提交前的并行请求可能都完成一次模型分类，事务只允许一条消息生效。
- `apps/api/src/repositories/form-repository.ts` 在表单暂停事务中创建后续只读问答。任务来源唯一关联原消息，暂停保存与后续入队一起提交或回滚。后续问答仅使用拆出的独立问题。
- `apps/api/src/repositories/workflow-repository.ts`、问答图及重试路由可用独立请求 ID 幂等重试失败问答，沿用公开 run ID 和事件序号，使用新的内部检查点。旧表单草稿继续等待。
- `apps/web/src/views/ChatView.vue`、表单操作卡及聊天 composable 提供一个文本输入控件。草稿操作卡保留拍场选择、显式联系同意、提交与取消，并遮盖联系信息。前端按消息来源衔接后续问答并支持只重试回答。
- `apps/api/drizzle/0004_chat-follow-up.sql` 新增两列以保存独立问题及问答重试的检查点标识。旧数据的空值仍使用原流程。真实数据库尚未应用迁移。

## 验证

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 151 项通过，覆盖分流、入站幂等、版本冲突、交接事务回滚、前端关联和问答重试 |
| `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` | 通过 |
| `pnpm eval -- --validate` | 13 条数据集用例结构有效 |
| Drizzle 迁移生成与再次比对 | 通过，迁移记录与 schema 一致 |
| `git diff --check` | 通过 |
| `pnpm test:e2e` | 2 项 Chromium 启动与代理冒烟检查通过，使用占位数据库地址 |
| 真实 PostgreSQL 迁移、模型分类与完整客服流程 | 待联调 |

在本地演示库应用 `pnpm db:migrate` 后，使用虚构信息走一轮“补充字段加拍场问题”，检查表单先暂停，问答只创建一次，再验证问答失败后的单独重试。

# 对话式表单、确认提交与中断恢复实施结果

TASK-009 r1，待验收，2026-11-27。对应DEC-010、架构9，源码基线c2ba167。TASK-008任务及结果已归档至history/TASK-008/r1-01-*，保留原待验收状态。

## 推送与模块提交

本轮开始执行 `git push origin main`，此前6个提交已推送，远程由8147896推进至c2ba167。本轮新增提交先本地保存，未push。

| 提交 | 模块 |
| --- | --- |
| 2584603 | 共享表单/回执/恢复契约及执行端口 |
| b1efb0c | 草稿、幂等回执、恢复请求、仓储与0003迁移 |
| de3d25f | agent-v2表单规划、候选提取、原生中断与恢复 |
| 98fd078 | 草稿/续填接口、等待状态调度与HTTP测试 |
| bd6a4a3 | 前端续填、拍场选择、明确确认、回执和恢复交互 |

最后一个文档提交保存本结果、架构、任务、决策与使用说明，完整提交号以git log为准。

## 实际修改与行为

- `packages/contracts/src/forms.ts`、`workflows.ts` 和 API `agent/ports.ts` 定义字段、版本、明确确认、回执、waiting_input、中断标识和表单定位信息。
- `apps/api/src/db/schema.ts`、`drizzle/0003_form_consultations.sql` 及元数据新增form_drafts、consultations、idempotency_requests，扩展运行中断/续填字段和助手消息output_key。迁移只生成，未执行。
- `repositories/form-repository.ts` 实现归属/租约/版本检查、草稿校验、恢复请求去重、事务提交和唯一回执。模型不能替用户同意；首次提交必须对应持久化的明确确认。修改增加版本，提交后崩溃重放复用原回执。已提交咨询不能通过取消假装撤回。
- `repositories/workflow-repository.ts` 支持等待状态、草稿定位、旧qa-v1及新agent-v2调度、取消和失败时关闭未提交草稿。暂停释放活动运行名额，插问不会覆盖原草稿。
- `agent/form-engine.ts`、`form-planner.ts` 和 `tools/form-fields.ts` 实现咨询任务、候选提取、缺项追问、独立interrupt等待、应用修改、确认提交。首次追问展示之前已完成的问答和来源。已消费requestId进入检查点，防止旧pending输入用于下一轮中断；每次合法续填重新计算崩溃领取预算，最多50次续填。
- `agent/engine.ts` 保留qa-v1原图与检查点锁；`worker.ts` 将图暂停持久化为等待状态，发布/检查点故障保留可接管租约。普通节点失败使用固定错误文案，不输出联系方式或原始服务错误。
- `routes/conversations.ts`、`app.ts` 接入GET草稿和POST续填/确认接口，沿用访客cookie与写接口Origin检查。新恢复请求202，幂等重试200，版本/状态冲突409，字段校验422。
- `apps/web/src/components/ConsultationForm.vue`、`composables/useConsultationForm.ts` 和会话/运行composable、ChatView集成表单草稿、自然语言续填、拍场选择、勾选同意、保存版本、摘要、确认提交、取消和回执展示。普通聊天不会自动续填；旧请求隔离，未保存修改时禁止确认，刷新时读取已有草稿。
- 更新README、architecture、decisions、task、conversations、knowledge-workflow、development-toolchain、implementation-plan及新增conversation-forms说明。本轮未修改Docker、模型供应商或凭据配置。

## 验证证据

| 检查 | 结果 |
| --- | --- |
| `corepack pnpm test` | 15个文件、105项测试通过 |
| `corepack pnpm typecheck` | 全workspace通过 |
| `corepack pnpm lint` | 首次发现测试未使用变量；修复后通过 |
| `corepack pnpm build` | 全workspace通过，前端159模块 |
| `corepack pnpm format:check` | 通过 |
| `git diff --check` | 通过 |
| 修复后的定向复验 | forms.test.ts的5项测试、API类型检查、该文件格式检查通过 |
| 独立安全审查 | 未发现阻断问题；检查归属、同意/确认、租约、幂等、恢复、取消与前端竞态 |

测试包含真实LangGraph配MemorySaver的多轮中断、旧pending恢复、提交后检查点前崩溃重放、旧qa兼容；模拟SQL事务分支、版本冲突与提交去重；Fastify注入鉴权/Origin/状态码；前端模拟请求的续填、重试、会话切换及旧读取隔离。

未运行真实PostgreSQL、模型、RAGFlow、Langfuse、Docker或浏览器联调；未执行db:migrate、db:seed、db:checkpoints。模拟SQL不能证明真实锁/唯一约束和迁移行为，composable测试不能替代按钮/选择框实际交互验收。

## 方案差异与剩余问题

本轮在既定M4范围内实施，没有替换技术栈或新增外部服务。新agent-v2独立于旧qa-v1，以免改变已有检查点语义；这是兼容性实现细节。表单写入与检查点仍为不同事务，通过租约、唯一约束、请求去重和回执重放处理崩溃间隙。

后续联调需配置环境变量，应用0000–0003迁移、准备演示目录和检查点，再验证真实模型提取、刷新/进程重启、并发续填、唯一回执、来源展示及两访客隔离。拍场必须尚未结束，过期演示种子需先更新。Langfuse完整追踪与正式身份体系仍未实现。

本地咨询回执不代表中国嘉德受理预约。未向Work自动同步文档；交接以本仓库文件为准。

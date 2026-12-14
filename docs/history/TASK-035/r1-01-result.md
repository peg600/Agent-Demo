# TASK-035 r1 · 多 Agent 实施与验证

2026-12-14，待验收。授权、任务编号、全部 50 个 ID 见[当前任务](task.md)和 [DEC-032](decisions.md#dec-032-按全量矩阵实施)。基线 `6c19484`，设计 v3.3，架构 v36 更新为 [v37](architecture.md)。保留 TASK-034 原任务和原结果的历史副本。当前工作区有未提交修改，未推送，未投放日常环境。保留用户工作区已有的未跟踪 PDF。

## 交付范围

[需求矩阵](requirements-matrix.md)保留相对于基线的 82 个 ID 和原通过条件。原 32 项保留标注的历史与回归证据，本轮 50 项进入对应的场景验证。P 36 项、R 10 项、I1～I7 33 项、I8 3 项按列明场景已验证。部分实现、已实现待验证、未实现、受阻、已延期、已取消各 0 项。以上是需求行为的核验结果。任务尚未由用户验收，没有以模型每次都答对或生产可用作为结论。

| 路径与关键文件 | 行为 |
| --- | --- |
| `apps/api/src/agent/` 中的 [planner](../apps/api/src/agent/planner.ts)、[continuation](../apps/api/src/agent/continuation.ts)、[protocol](../apps/api/src/agent/protocol.ts)、[synthesis](../apps/api/src/agent/synthesis.ts)、各领域图、engine、worker 和 online-runtime | 受控拆分与规划校验、上一轮对象绑定、缺字段请求、动态补依赖、按渠道核实推荐、分批交付、预算与取消 |
| `apps/api/src/repositories/` 中的 workflow、workflow-task、query-choices 和 [workflow-handoff](../apps/api/src/repositories/workflow-handoff.ts)，`apps/web` 的 ChatView、useConversations 和 Vite 配置 | 查询等待与表单并存、版本化候选、过期与重启、撤回后的预览及重试、旧协议交接和界面恢复 |
| `apps/api/src/adapters/` 及 `tools/` 中的 knowledge-releases、ragflow、lot-client、lot-search、tracing、auctions、knowledge、reviewed-faq | 适用范围、章节与原文例外、跨页筛选、相似参考与结果限制分离、交付复核与跨进程计量 |
| `packages/contracts/src/` 的 knowledge、lots，[共享 Runtime](../packages/agent-runtime/src/index.ts)、入库依赖清单和锁文件、[依赖检查](../scripts/check-dependencies.mjs) | 角色、渠道和单件范围、事实与推断契约、按证据变化判断重复调用、应用边界 |
| [入库结构](../apps/api/src/db/ingestion-schema.ts)、[0014 迁移](../apps/api/drizzle/0014_ingestion_feedback.sql)和 Drizzle 元数据 | 登记调用前的配额和恢复点，关联文件修订，扩展拍品阶段。旧版队列有积压时阻止升级 |
| `apps/ingestion/src/` 的 [daemon](../apps/ingestion/src/daemon.ts)、[action-journal](../apps/ingestion/src/action-journal.ts)、model、private-graph、queue-store、queue-worker 和 queue-snapshot | 独立进程、心跳、限流、停止与恢复。拒绝继承外部回调配置，按步骤核验摘要，不把原文放入状态日志 |
| [文档图](../apps/ingestion/src/document-agent.ts)、[范围证据](../apps/ingestion/src/scope-evidence.ts)、[反馈图](../apps/ingestion/src/feedback.ts)、file-worker、file-report、document-index、ragflow-stage、release、`apps/ingestion/docling/` | 标题与条款、混排策略、局部 OCR、工具反馈、实际检索、分组评分、局部重建与版本审核。文件常驻进程从宿主机只向隔离容器传入当前文件字节 |
| [拍品图](../apps/ingestion/src/lot-queue.ts)、[抽取](../apps/ingestion/src/lot-features.ts)、lot-cli、lot-local、lots 和 [releases](../apps/ingestion/src/releases.ts) | 批次断点、原文引句核实、冲突修订、复用向量、指标、ES 对账和迟到清理。拍品按批执行，恢复需提供原文件 |
| `evals/benchmarks/`、[拍品评测](../scripts/lot-eval.mjs)、`tests/fixtures/guardian-autumn-2026/`、`tests/integration/`、`tests/e2e/support/dispatch-restart.mjs` 及各模块测试 | 标注、同题对照、联合负载、真实服务与受控反例。README、设计、任务、矩阵、决策、架构、代码导读、本机手册和环境模板已同步 |

## 验收证据

[验证记录及复现命令](task035-validation.md)列出测试输入、决策路径、允许动作、分支、停止条件、模型与工具调用、真实和受控数据的边界。按对应场景复验，通过数不能替代未知场景评估。

- `pnpm check` 通过依赖检查、ESLint、类型检查、构建，Vitest 49 个文件共 500 项，公开样本 4 项。`pnpm format:check`、`git diff --check` 通过。两组独立 Node 评分测试合计 7/7。评估集结构 13 项通过，真实模型加固定夹具 13/13。
- 另建无 node_modules、无 dist 的临时源码树，冻结锁文件、离线安装后递归构建，导入 API 和入库产物。独立构建 `gard-agent:check035`，在禁网只读容器核查 119367 条路径和模块入口，未含环境文件、备份、收件箱、测试、知识目录和入库应用。实际服务启动另由隔离联调覆盖。
- 调度 28/28 含两项实模。补充撤回后的取消与重试后，常规调度复测 26/26。检查点 1/1，离线队列 6/6，Chromium 无头端到端 24/24。独立追踪探针 1/1。
- 真实客服和文档问答 3/3，包括官方图录页。文件发布与反馈 6/6，拍品 7/7，联合检索 1/1。追加 36 轮客服与三批隔离发布，首答和完成 P95 分别为 2034、2485 ms。
- 逐项核对矩阵的 21 个阶段、稳定 ID、原始通过条件、证据、状态合计、链接以及上轮归档。未同步到 Work。

## 差异、失败及独立复核

- 原设计保留确定性模板路径。文件和拍品各有独立图，使用同一离线作业与调用记录。用 PostgreSQL 租约及摘要恢复，不依赖图保存完整原文。恢复期数据库中的私有产物可能含正文。终态清理和超期失败缓存策略见[本机手册](local-development.md#task-035-入库与验证)。人工作业材料及拍品缓存仍须受限保管。
- 独立设计复核后，补齐跨分支的适用性判断、参考作者与结果条件分离、抽取否定范围、修订身份及固定基准退化保护。安全评审发现追踪外发、长期留存、旧作业积压、错关联、漏计工具额度、OCR 跨页范围冲突和未关联索引。已对离线图加保护，收紧工具状态和范围复查，增加迁移检查、终态清理、回执对账与并发引用保护，分别以单测、独立 PG 和真实索引复验。
- 本机 RAGFlow 拒绝额外的 description 字段。最终采用先查无同名集、登记创建意图、按作业核对空集和引用再回收。并行构建时曾遇 PG 连接超时，另一次 ES 测试的本机 Docker 调用失败。隔离重跑通过，保留这些波动。Word 层级复测时实模曾漏判表格，已增加结构计数、冲突送审和反例，复测选择 use_tables。
- 实模有时因证据不足直接停止。两组完整对照均改善了人工例外和自动题召回。首组修复后自动题仅答对 2/5，最终复测答对 3/5，仍有漏召回和误引，均转复核。下一步应扩大独立人工集，检查跨段证据和精确答案判定，禁止放宽审核来提高数字。单 Agent 对照一次 RUN_FAILED 原因未判明。实际部署升级、生产规模、长期满载及真实服务宕机未验证，未设置单价，不报告虚构金额。

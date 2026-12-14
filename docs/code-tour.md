# 从一件拍品读懂嘉德客服

以 [齐白石《荷塘双凫》图录 2609](https://www.cguardian.com/auctions/item-detail?categoryId=GD-2026-CN006-008-024&auctionId=GD-2026-CN006&itemCode=2609) 为例。可以从两个方向读代码。先看“为什么客服能查到这件拍品”，再看“客服如何把这件拍品和它所在专场的规则联系起来”。

下文跟踪实际调用路径。读到“入库”时，可对照[设计 §5.6](../MULTI_AGENT_DESIGN.md#56-入库决策与质量反馈)与[需求矩阵](requirements-matrix.md)。先分清三种步骤。程序核验来源、限制预算和控制发布。模型在给定证据和工具中选择下一步。检索结果与原文位置一起决定是否进入复测或人工复核。

## 先看应用和共享包

[pnpm-workspace.yaml](../pnpm-workspace.yaml) 同时注册了 `apps/*` 和 `packages/*`。放在哪里取决于代码的职责。网站、客服服务和离线命令各有启动入口，共享包由它们导入。一个应用可以启动多种进程，一个进程也可以执行多个逻辑 Agent。

| 目录 | 从哪里读起 | 负责什么 |
| --- | --- | --- |
| `apps/web` | [ChatView.vue](../apps/web/src/views/ChatView.vue) | Vue 聊天页，组合消息、来源链接、候选卡片与预约表单 |
| `apps/api` | [server.ts](../apps/api/src/server.ts)、[worker.ts](../apps/api/src/worker.ts) | 同一个应用的两种进程。Fastify 接收 HTTP 请求和推送 SSE，Worker 领取任务并执行 Agent |
| `apps/ingestion` | [lot-cli.ts](../apps/ingestion/src/lot-cli.ts)、[release.ts](../apps/ingestion/src/release.ts) | 离线运行，分别处理结构化拍品和规则文档。客服对话不能直接调用发布命令 |
| `packages/contracts` | [lots.ts](../packages/contracts/src/lots.ts)、[knowledge.ts](../packages/contracts/src/knowledge.ts)、[workflows.ts](../packages/contracts/src/workflows.ts) | 用 Zod 校验拍品、知识、运行事件和选择请求。未知或不一致的数据在使用前被拒绝 |
| `packages/agent-runtime` | [index.ts](../packages/agent-runtime/src/index.ts) | `defineTool` 定义工具，`createAgentRuntime` 约束工具范围、输入输出、调用次数、时间及取消。业务规则留在各应用里 |

## 到哪里找 Agent 的判断

| 想看什么 | 从这里开始 | 可核对的行为 |
| --- | --- | --- |
| 在线拆分与补依赖 | [planner.ts](../apps/api/src/agent/planner.ts)、[continuation.ts](../apps/api/src/agent/continuation.ts)、[workflow-task-repository.ts](../apps/api/src/repositories/workflow-task-repository.ts) | 简单请求走短路径，复杂任务校验依赖和参数。待澄清时释放槽位，恢复时检查来源与会话 |
| 多个答案如何合并 | [synthesis.ts](../apps/api/src/agent/synthesis.ts)、[policy-graph.ts](../apps/api/src/agent/policy-graph.ts) | 先确认渠道、专场、角色、单件例外，再给出适用建议。证据缺失的拍品保留待确认 |
| 拍品原文如何转为特征 | [lot-queue.ts](../apps/ingestion/src/lot-queue.ts)、[lot-features.ts](../apps/ingestion/src/lot-features.ts) | 结构列由程序读取。长描述分段抽取，校对原文引句和位置。推断只参与检索。版本摘要控制复用范围 |
| 文件为何只重读一页 | [document-agent.ts](../apps/ingestion/src/document-agent.ts)、[ocr.py](../apps/ingestion/docling/ocr.py) | 从 inspect 进入 repair、structure。模型只选择动作，宿主限定页码和目标，工具失败时拒绝确认 |
| 如何发现漏召回 | [feedback.ts](../apps/ingestion/src/feedback.ts)、[file-report.ts](../apps/ingestion/src/file-report.ts) | 分别评估人工和生成题。缺片段时仅允许同范围相邻合并，固定题目复测。有答案却答错时不改索引 |
| 谁能让成果上线 | [action-journal.ts](../apps/ingestion/src/action-journal.ts)、[releases.ts](../apps/ingestion/src/releases.ts) | 持久化调用配额、恢复点和错误。候选、审核、生效指针分别核验。模型工具中没有发布操作 |

## 一件拍品如何变得可查

```mermaid
flowchart LR
  A[官网列表与拍品详情] --> B[本机 JSON 批次]
  B --> C[lot-cli stage]
  C --> D[TEI 生成向量]
  D --> E[(Elasticsearch 拍品索引)]
  C -->|读回校验| V[(PostgreSQL 版本表)]
  V --> F[approve 审核]
  F --> G[publish 复核并切换生效版本]
  G --> H[(release_heads)]
  H -->|当前可见版本| I[业务 Agent]
  E -->|只读别名| I
```

1. [30 件增量清单](../tests/fixtures/guardian-autumn-2026/painting-30.json) 记录作者、题名、图录号、所属专场、官网链接和 SHA-256。完整图录正文留在本机。[重建脚本](../scripts/guardian-painting-batch.mjs) 以无头浏览器打开清单中的官方详情页，清理排版空格并区分题识、钤印、上款和来源。碰到撤拍、归属不符或内容变化会停止。运行脚本只生成 JSON 文件。官网限制访问时停止，若本机保留本轮详情缓存，可用 `--offline` 核验重建。
2. [lot-input.ts](../apps/ingestion/src/lot-input.ts) 读取 JSON 或 CSV。[lots.ts](../apps/ingestion/src/lots.ts) 的 `stageLots` 核对拍场与拍卖会、同一拍品 ID 和图录号冲突。[lots.ts 契约](../packages/contracts/src/lots.ts) 的 `lotFingerprint` 计算内容摘要、向量缓存键和版本。相同数据可以重放。
3. [lot-local.ts](../apps/ingestion/src/lot-local.ts) 连接本机 TEI 和共享的 RAGFlow ES 实例，拍品使用独立的 `auction_lots_stage_v1` 索引。候选写入后经 `auction_lots_read` 别名读回核验。图录号 2609 是人看的编号，`lotId` 是官网拍品标识，`recordVersion` 区分同一拍品的不同内容版本。
4. [releases.ts](../apps/ingestion/src/releases.ts) 管理审核和发布。新候选经历 `verified → approved → published`。发布会核对当前来源的修订号及前一版本，在同一数据库事务里切换当前指针。原版保留到新版发布。撤回会让该版本失去在线可见性，物理清理可以稍后进行。
5. [lot-client.ts](../apps/api/src/adapters/lot-client.ts) 获取当前有效的版本清单，Worker 只有只读别名的检索权限。[lot-search.ts](../apps/api/src/adapters/lot-search.ts) 负责精确查询、文本与向量检索、版本复核和相似作品查询。搜索前后都核验版本，交付前由 [knowledge-releases.ts](../apps/api/src/adapters/knowledge-releases.ts) 再核对。

**调试提示**　当 ES 里能搜到而客服查不到时，先查该版本是否已发布、是否在有效期内和 `release_heads.current_id` 是否指向它，再核对 Worker 开关、只读别名与拍场归属。不要绕过发布机制改索引。

## 一条消息如何拆开执行

试问“齐白石《荷塘双凫》在哪个专场？该场保证金多少？另外，委托他人代领需要什么材料？”下面是可能的任务依赖，实际计划由 Supervisor 和程序校验共同决定。

```mermaid
flowchart TD
  M[用户消息] --> S[Supervisor 规划]
  S --> A[A 拍品定位与拍场核对]
  S --> C[C 通用代领规则]
  A -->|拍卖会 ID 与专场 ID| B[B 核对该专场保证金]
  A --> R[按完成顺序更新答复]
  B --> R
  C --> R
  R --> W[聊天页接收 SSE]
```

A 和 C 没有依赖，可以由不同 Worker 同时执行。B 依赖 A 返回的结构化专场标识。只找到通用须知时，B 应说明缺少该场可靠依据。即使 B 需要补充信息，已经完成的 C 也能先显示。

| 顺序 | 文件 | 阅读重点 |
| --- | --- | --- |
| 1 | [conversations.ts](../apps/api/src/routes/conversations.ts)、[conversation-repository.ts](../apps/api/src/repositories/conversation-repository.ts) | 校验当前访客与会话，把消息和运行写入 PostgreSQL。前端通过会话 SSE 获取进展 |
| 2 | [agent/worker.ts](../apps/api/src/agent/worker.ts)、[engine.ts](../apps/api/src/agent/engine.ts) | Worker 从数据库领取运行或任务。引擎装配模型、检索器和检查点。适用时可直接走已审核 FAQ 或简单知识问答 |
| 3 | [form-engine.ts](../apps/api/src/agent/form-engine.ts)、[planner.ts](../apps/api/src/agent/planner.ts) | LangGraph 主流程、标准与只读模式、Supervisor 拆解、任务数和依赖环检查。只读模式不能创建预约 |
| 4 | [workflow-task-repository.ts](../apps/api/src/repositories/workflow-task-repository.ts)、[protocol.ts](../apps/api/src/agent/protocol.ts) | 从 `dispatchTasks`、`claimTask`、`requestScope`、`completeTask` 看任务如何落库、领取、补依赖和交付。租约防止被接管的旧 Worker 继续写结果 |
| 5 | [read-task.ts](../apps/api/src/agent/read-task.ts)、[online-runtime.ts](../apps/api/src/agent/online-runtime.ts) | 将任务分给领域处理器，限定各自能使用的工具。例如规则 Agent 只能检索与补充政策证据 |
| 6 | [auction-graph.ts](../apps/api/src/agent/auction-graph.ts)、[lot-graph.ts](../apps/api/src/agent/lot-graph.ts) | 拍卖业务 Agent 的两条路径。前者查拍卖会与拍场，后者查具体作品并返回图录链接、证据及所属拍场 |
| 7 | [policy-graph.ts](../apps/api/src/agent/policy-graph.ts)、[ragflow.ts](../apps/api/src/adapters/ragflow.ts) | 规则 Agent 按适用范围检索、补充证据并组织引用。缺少拍场范围时，可通过 `NeedsSessionScope` 请求调度器补一次定位依赖 |
| 8 | [workflow-repository.ts](../apps/api/src/repositories/workflow-repository.ts)、[useWorkflow.ts](../apps/web/src/composables/useWorkflow.ts) | 追踪运行、预览和终态，按会话游标消费事件。完成的独立结果可先展示 |

这里的两个在线 Worker 是同一种程序的两个副本。哪个副本空闲且领取到就绪任务，哪个就执行对应角色。增加 Worker 数量提高的是并发执行能力。

## 查询澄清和预约为什么能同时存在

假设预约已填好称呼，此时又问一个能匹配多个拍场的问题。[ClarificationCard.vue](../apps/web/src/components/ClarificationCard.vue) 在相关答复下列出候选。[useConversations.ts](../apps/web/src/composables/useConversations.ts) 提交运行 ID、任务 ID、版本和候选 ID。[query-choices.ts](../apps/api/src/repositories/query-choices.ts) 校验归属、有效期和当前证据，只重新排队该查询及必要的只读后继。已经填写的预约继续保留。预约的联系同意与最终提交仍需独立操作。候选有效期为 30 分钟。

可对照 [浏览器回归](../tests/e2e/clarification.spec.ts) 和 [调度并发测试](../tests/integration/task-dispatch.test.mjs) 阅读跨轮插问、刷新、重复点击和旧租约失效。

## 规则文件如何入库

规则文档走 [release.ts](../apps/ingestion/src/release.ts)。[file-worker.ts](../apps/ingestion/src/file-worker.ts) 验证文件摘要，调用禁网 [Docling 容器](../apps/ingestion/docling/parse.py) 读取文字层 PDF 或 DOCX。[queue-store.ts](../apps/ingestion/src/queue-store.ts) 保存作业、租约和重试状态。[queue-worker.ts](../apps/ingestion/src/queue-worker.ts) 运行分段与质检工具。[document-index.ts](../apps/ingestion/src/document-index.ts) 向 RAGFlow 写入外部切片，核对原文位置与摘要。规则和拍品最终都由同一套发布版本表控制可见性。

本地启动、发布命令与回退边界见[开发手册](local-development.md#task-032-版本发布与在线检索)。本次导入数据与回归证据见[TASK-033 实施结果](history/TASK-033/r1-01-result.md)。

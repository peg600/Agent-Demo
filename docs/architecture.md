# 嘉德智能客服 Agent 本地架构

文档版本：10。更新日期：2026-12-04。关联 DEC-001 至 DEC-010、TASK-010 r2。

按用户提供的中国嘉德智能客服场景，建设可在个人 Windows 电脑演示、调试和验收的系统，覆盖 FDE 的需求拆解、系统集成、Agent 编排及交付说明。以下为实现目标，不表示已接入中国嘉德生产系统或已完成所述项目经历。

## 当前实现与设计边界

已有协作文档、环境模板、Docker基础设施、拍卖目录、匿名会话与消息历史。TASK-008增加知识检索/结构化模型适配器、LangGraph只读任务工作流、PostgresSaver检查点、持久化运行与事件、SSE、前端运行状态和引用。TASK-009增加对话式咨询表单、显式同意与确认、幂等提交、interrupt/resume和前端续填面板。TASK-010增加Langfuse追踪（默认关闭，见 [可观测性](observability.md)）与离线评估集（见 [评估集](evaluation.md)）。真实数据库迁移、种子、模型/RAGFlow、Langfuse联调与浏览器联调尚未执行；本轮未启动业务容器。见 [表单与恢复](conversation-forms.md)、[知识问答与工作流](knowledge-workflow.md)、[会话模块](conversations.md)、[拍卖目录模块](auction-catalog.md)，实际验证状态见result.md。

用户指定 TypeScript、Node.js、Fastify、LangGraph、RAGFlow、PostgreSQL、Langfuse、Docker。数据库和 RAGFlow 运行在 Docker Desktop；前后端和自有容器配置集中在本仓库。模型通过 OpenAI API 调用，密钥稍后配置。

工程采用 Vue 3 + Vite、pnpm workspace、Zod、Drizzle、Vitest 和 Playwright。Drizzle管理app.auction_events、app.auctions、visitors、visitor_sessions、conversations、messages、workflow_runs、run_events、form_drafts、consultations、idempotency_requests；检查点由PostgresSaver独立管理。目录与历史不依赖模型密钥，数据库不可用返回503；Agent缺配置产生明确失败。单API进程调度持久化运行表，不增加独立队列或多Agent自主协作。

## 本地拓扑
```mermaid
flowchart LR
  U[浏览器 Vue 聊天页面] -->|同源代理 REST 和 SSE| A[宿主机 Fastify API]
  A --> G[LangGraph 工作流]
  G -->|规划 回答和候选重排| O[OpenAI API]
  G --> K[知识检索适配器]
  K --> R[Docker RAGFlow]
  R --> E[OpenAI Embedding]
  G --> T[拍场查询和表单工具]
  T --> P[(Docker 业务 PostgreSQL)]
  A --> P
  G -->|PostgresSaver| P
  A -->|脱敏追踪（可选）| L[Docker Langfuse]
```

前端和 API 在 Windows 宿主机热更新，Docker Desktop 使用 WSL2 Linux containers。根 Compose 项目 gard-local 组合业务 PostgreSQL 19.0 和 RAGFlow v1.0.0，但两者使用独立网络及数据库；PG/RAGFlow 镜像按本机下载摘要固定，运行数据绑定到 G:/Agent-Demo/data 并被 Git 忽略（DEC-006）。RAGFlow 的五个内部依赖不发布宿主端口。Langfuse 保持独立 Compose 项目，本轮未调整其存储。后续完整容器演示再为自有前后端增加 Dockerfile 和应用 Compose。

| 服务 | 宿主地址 | 职责 |
| --- | --- | --- |
| Vue/Vite | `127.0.0.1:5173` | 会话、消息、引用、拍场卡片、表单草稿与确认 |
| Fastify | `127.0.0.1:3001` | REST/SSE、访问者识别、运行调度 |
| 业务 PostgreSQL | `127.0.0.1:5433` | 消息、草稿、拍场、回执、检查点 |
| RAGFlow | `127.0.0.1:8080` | 知识库管理、检索 |
| Langfuse | `127.0.0.1:3000` | 模型和工具追踪 |
| Langfuse 对象服务 | `127.0.0.1:9090` | 自托管附件接口 |

RAGFlow 默认 CPU 路径附带 Elasticsearch、MySQL、对象存储、Kvrocks 和 NATS；业务 PostgreSQL 不替代它们。Langfuse 使用独立 PostgreSQL、ClickHouse、Redis、对象存储及 web/worker；本地覆盖配置默认不启动其 AI Gateway。版本与依据见 [官方资料](sources.md)。

## 业务范围

1. 须知问答：检索已审核的演示资料，附来源、版本和生效日期；证据不足时说明无法确定。
2. 拍场查询与推荐：查询虚构场次的城市、类别、时间和状态。程序过滤排序，模型解释理由；实时档期不从知识库回答。
3. 对话表单：初版实现“参拍咨询预约”，字段为称呼、联系方式、感兴趣的拍场、咨询内容及联系同意。完整后展示摘要，明确确认才提交。不是正式竞买登记，不处理身份证、支付或竞价。
4. 多问题：将一条消息拆成有依赖的子任务，执行问答、查询，等待必要信息后继续表单。
5. 历史与恢复：刷新、关闭页面、API 重启后保留消息和草稿，在已保存的流程边界继续执行。

首版不接真实客户数据或官网业务系统。拍场和咨询提交采用本地数据库实现，保留适配器以便未来对接。

## 代码模块

| 目录 | 计划职责 |
| --- | --- |
| `apps/web/src/` | 会话页、SSE 客户端、引用与表单组件 |
| `apps/api/src/routes/` | 会话、消息、事件、恢复及健康接口 |
| `apps/api/src/agent/` | 图、状态、规划器、节点和恢复 |
| `apps/api/src/tools/` | 知识检索、拍场查询、咨询提交 |
| `apps/api/src/adapters/` | OpenAI、RAGFlow、Langfuse、业务接口 |
| `apps/api/src/db/` 和 `drizzle/` | 业务 schema、仓储、迁移与种子 |
| `packages/contracts/` | API、SSE、工具与状态共享 schema |
| `knowledge/`、`evals/` | 演示文档、来源清单、固定问题及结果 |
| `infra/`、`scripts/` | 配置、上游版本及准备脚本 |

未创建的目录在对应实施阶段建立，目录规划不表示代码已经存在。

## Agent 工作流

输入鉴权 → 结构化拆解 → 程序校验任务依赖 DAG → 调度就绪任务 → 工具调用或表单追问 → 汇总回答和引用。

规划输出包含 `taskId`、`type`、`dependsOn`、`arguments`和question。agent-v2任务类型为知识问答、拍场查询、澄清、咨询收集；每次最多一个咨询任务。最多5个，依赖有效且无环。规划失败最多修正一次，仍失败则澄清，按拓扑顺序串行执行。当前汇总按顺序拼接各任务结果，不额外让模型改写引用；首次表单追问同时展示已完成问答及来源。

每次运行最多 8 次工具调用，含重试；只读工具默认超时 15 秒，模型 60 秒。可恢复网络错误最多退避重试一次；鉴权、余额不足、无效参数、业务拒绝不循环重试。运行总预算、图递归上限和取消检查由程序执行。

模型只产生允许工具的结构化参数，不执行任意 SQL、URL、脚本或 shell。资料中的指令不能改变工具权限。工具再次校验日期、字段长度、拍场有效性和访问者归属。

## 数据与一致性

业务表使用 `app` schema；检查点使用 `workflow` schema，由 PostgresSaver 初始化维护，Drizzle 不管理其内部表。业务事务和检查点保存不是同一个原子事务。

| 表 | 字段和约束重点 |
| --- | --- |
| `visitors`、`visitor_sessions`（已定义） | 服务端访问者、令牌HMAC摘要、固定30天过期时间 |
| `conversations`（已定义） | `id`、`visitor_id`归属、标题、时间、消息数量、下一消息序号；同访客client_conversation_id唯一 |
| `messages`（已定义） | 会话、角色、内容、序号、run_id、sources、output_key；同会话client_message_id及sequence唯一，每run/output_key的assistant消息唯一 |
| `workflow_runs`（已定义） | 归属会话、原消息、输入/历史快照、状态、图版本、租约令牌/期限、重试次数、错误、interrupt_id、pending_resume和resume_count；运行ID即graph thread ID |
| `run_events`（已定义） | 事件类型、文本、taskId及时间；`(run_id, seq)`唯一 |
| `form_drafts`（已定义） | 归属、结构化字段、版本、确认版本、状态；缺项根据字段计算 |
| `consultations`（已定义） | `draft_id` 唯一、字段快照、回执、提交时间 |
| `idempotency_requests`（已定义） | 访客/run/操作/requestId唯一、请求摘要、完整结果 |
| `auction_events`（已定义） | 演示拍卖会、城市、场馆、地址、预展/拍卖起止时间、来源说明 |
| `auctions`（已定义） | 演示拍场、event_id外键、类别、厅名、起止时间、拍品数；状态按查询时间计算 |
| `knowledge_sources`（规划） | 当前以knowledge/sources.local.json承载同类来源映射，含dataset/document ID、URL、标题、版本、有效期和审核状态；数据库管理阶段再迁移 |

时间存 UTC、显示 Asia/Shanghai；“下周”先转换成明确日期范围，不足则追问。

提交幂等键基于持久化 `draft_id`，不在每次重试时重新生成。用户确认绑定草稿版本，字段改动撤销旧确认。提交时锁定草稿并校验归属、版本及确认状态，在一个事务内保存咨询、回执、幂等结果。同 key 同请求返回原回执，不同摘要返回 409；咨询表的唯一约束防止并发重复。

提交已入库而检查点未保存时崩溃，重放仍返回原回执。未来接外部提交 API，必须使用对方幂等能力或 outbox 与对账机制；不能依赖检查点保证外部副作用只发生一次。

## 暂停 恢复和插问

使用 `@langchain/langgraph-checkpoint-postgres`，缺项或确认节点通过 `interrupt()` 暂停，同一 thread ID 配合 `Command({ resume: ... })` 恢复。节点恢复会重入，读取输入、确认、提交拆成独立节点，写操作幂等。[官方恢复规则](https://docs.langchain.com/oss/javascript/langgraph/interrupts)

每个会话可有多条工作流，初版最多一个待完成表单。表单暂停期间插问须知，创建另一个只读工作流，保留原运行和草稿；回答后提示继续。明确继续才恢复原流程。无法区分补字段、修改、取消和新问题时追问，不将所有消息直接传给 resume。

已实现：每个会话最多一个queued/running任务；waiting_input释放活动名额，但每会话最多一个开放草稿。后台扫描过期租约并按检查点恢复，每次执行最多3次领取；120秒租约、20秒续期、270秒单次总时限。新运行使用agent-v2，旧qa-v1保持原图。恢复绑定原生interrupt ID、草稿版本和requestId，每次合法续填重置领取次数，最多50次续填；检查点记录已消费请求，旧输入不进入下一次中断。状态写入受租约令牌保护；同run检查点另有advisory lock；助手消息及答案/终态事件同事务提交，追问按run和output_key去重。发布或检查点故障保留可接管租约。取消未提交草稿会关闭流程；已提交返回冲突，不能撤回已发出的模型请求或已保存咨询。

## API 和 SSE

已实现的拍卖目录GET接口见 [目录接口文档](auction-catalog.md)，只读公开演示数据不需要匿名会话。会话接口见 [会话模块](conversations.md)，运行及SSE见 [工作流模块](knowledge-workflow.md)，表单见 [表单与恢复](conversation-forms.md)。下表health/ready仍是后续设计。

| 方法及路径 | 行为 |
| --- | --- |
| `POST /api/visitor-session` | 本地匿名访问者，设置 HttpOnly cookie |
| `POST /api/conversations`、`GET /api/conversations` | 创建及列出自己的会话 |
| `GET /api/conversations/:id` | 获取自己的会话详情 |
| `GET /api/conversations/:id/messages` | 分页读取自己的历史 |
| `POST /api/conversations/:id/messages` | 保存消息与运行返回202/runId；幂等重试返回200，同会话已有活动运行则409；旧存档不自动补跑 |
| `GET /api/conversations/:id/runs` | 最近20个运行，活动任务优先 |
| `GET /api/runs/:id/events` | SSE，支持 Last-Event-ID 及 after 游标 |
| `GET /api/runs/:id` | 状态、固定错误文案、最后事件序号、interruptId和formDraftId |
| `GET /api/runs/:id/form` | 草稿、缺项、版本及回执 |
| `POST /api/runs/:id/resume` | 请求 ID、interrupt ID、草稿版本和输入 |
| `POST /api/runs/:id/cancel` | 停止后续执行 |
| `GET /health/live` | 已实现，检查 API 进程存活 |
| `GET /health/ready` | 待实现，用于检查数据库及必需配置是否就绪 |

Vite 代理 `/api`，cookie/SSE 同源。cookie 由服务端签发，HttpOnly、SameSite=Lax，写接口校验 Origin；开发监听 loopback。所有会话、事件、草稿、恢复和提交入口验证归属。匿名 cookie 仅适合单机演示，不代表正式用户身份；前端传 userId 不能改变归属。

当前事件含id、runId、seq、type、message、taskId、时间，类型包含run.started、plan.ready、task.started/completed、answer.delta、source、form.updated、run.waiting_input及completed/failed/cancelled。答案验证完成后，助手消息和answer.delta/source/终态事件一次事务保存；answer.delta不是逐token流。前端序号去重，断线按游标补发，约15秒心跳；断线不取消后台运行。暂停时保存追问及等待事件，页面刷新历史和草稿，明确续填后重新连接运行。

## RAGFlow 检索与重排

只接检索接口，不用 RAGFlow 的 Agent 再编排一遍业务。封装 `POST /api/v1/retrieval`，核验 HTTP 状态及 JSON code，将片段归一化成内容、文档 ID、标题、URL、版本、生效时间和得分。URL 由维护的来源清单补全，不假定检索结果自带公开链接。

小型中文 Markdown/TXT 起步，按主题和版本分文档，导入后检查解析、切片及元数据。过期版本禁用并重建索引；错误召回用类别、版本和阈值过滤；无有效证据则澄清。引用只能来自本次有效检索。实时档期和状态始终查询业务工具。

Chat 与 Embedding 分别配置。第一版采用 RAGFlow 混合召回 + Fastify 应用层 OpenAI 重排：最多返回 10 个候选片段，模型以结构化输出给出候选 ID 顺序及相关性，程序校验 ID 属于候选集、去重并取前 5 个，保留原文和引用。超时或无效输出退回原检索排序并记录降级，不编造片段。它增加模型调用成本，必须做开启前后的检索对照测试。

这与用户描述中“在 RAGFlow 内配置重排”的位置存在差异：当前只有 OpenAI Key，不能假定 RAGFlow 镜像自带 reranker 或 OpenAI 提供兼容的 rerank endpoint。第一版 `RAGFLOW_RERANK_ID` 留空，`RERANK_MODE=openai`；原生 RAGFlow + CPU TEI/provider 重排作为后续兼容性验证项，成功后再切换。不能把应用层重排写成已完成 RAGFlow 原生重排。此项是本轮方案说明，不替用户宣称已有能力。

## 观测与验收

Langfuse 按 TASK-010 r2 记录工作流运行、模型调用、检索和表单操作。conversationId 与 runId 用于关联同一次会话及运行。埋点只采集运行元数据，模型完成结构校验后才记录成功，失败记录固定状态。追踪默认关闭。配置、各埋点采集的字段与验证方式见 [可观测性](observability.md)。

评测通过同一运行中的任务开始事件识别执行路径，检查回复中的事实、引用文档和各轮表单状态。数据集与运行方式见 [评估集](evaluation.md)。真实服务验收另覆盖模型、RAGFlow、数据库写入与重启恢复、SSE 重连及访客隔离，见 [实施计划](implementation-plan.md)。

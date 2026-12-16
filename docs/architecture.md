# 嘉德智能客服 Agent 本地架构

文档版本 42，更新于 2026-12-16。关联 DEC-001 至 DEC-037、TASK-041 r1。按 [DEC-036](decisions.md#dec-036-python-日常切换与时延分析) 完成日常切换，原 Node.js 的 [0014 和镜像](local-development.md#task-036-日常升级)作为回退点。

## Supervisor 实验分支

仅在 `codex/supervisor-ab` 内，按 [DEC-037](decisions.md#dec-037-supervisor-独立实验) 增加进程级开关。默认 A 继续运行 Python 原规划。B 在续问与已有直达路径之后处理无可用历史的有限组合问法。图录号由宿主解析，疑似作者经短分类，宿主编译拍品定位、依赖拍场的规则与可选独立提货，再走同一 v2 校验、执行、检索与交付。无法覆盖的请求走原规划，分类不确定时澄清。实验没有改变协议或数据结构。

[双组回放](task041-supervisor-ab.md) 仅用于开发，回环 3011、3012 各自连接临时 PostgreSQL 与双 Worker。只共享只读检索服务和相同模型配置，队列、访客及检查点隔离。没有真实用户分流。以下日常环境仍运行原版。

## Python 日常环境

Vue 5173 代理到回环 3001。独立 Compose 项目 gard-daily 将 3001 映射到 API 内部 3002，另有两个在线 Worker。gard-daily-db 的 PostgreSQL 19 不开放宿主端口，按 DEC-006 绑定 G 盘项目 data/postgres-python-daily。独立密码、访客 Cookie、运行队列、工作流检查点、入库目录与新拍品索引。发布与目录四表来自停写快照。旧记录留在原库。共用原 RAGFlow、ES、TEI，原文档与拍品只读。API、Worker 将摘要经 OTLP/HTTP 送到原本机 Langfuse。见[日常手册](../backend/README.md)及[实施记录](history/TASK-040/r1-01-result.md)。

## Python 隔离验证环境

按 [DEC-034](decisions.md#dec-034-python-并行迁移与首轮范围)、[DEC-035](decisions.md#dec-035-python-后续阶段) 和[迁移计划](../PYTHON_MIGRATION_PLAN.md)，TASK-039 时主工作树仍运行 Node.js。Python 分支使用 [backend](../backend/README.md) 独立启动。对照证据见[迁移矩阵](python-matrix.md)、[验收记录](task039-validation.md)和[本轮结果](history/TASK-039/r1-01-result.md)。后文按原版本保留 Node 细节。

| 边界 | 实际实现 |
| --- | --- |
| 数据 | PostgreSQL 19 回环 55433，独立密码与卷。Alembic 接管 app，Python AsyncPostgresSaver 单独初始化 workflow。gard_python 仅保留白名单四表快照和空运行表。联调、演练及测试分别克隆。Node 对照仅用 gard_e2e_* |
| 入口 | Vue 5174 代理到 Uvicorn + FastAPI 3002，访客 Cookie 单独命名。Pydantic 严格校验后入库，SSE 独立游标从 PG 重放。表单、候选、幂等与撤回时的交付复核由事务保证 |
| 在线 | 两个 Python Worker 轮询领取，租约共享预算。主控生成受限任务，拍品、拍场、规则各取有效资料，缺项时申请受限依赖，综合判断仅选择有依据的项。预约图保存独立检查点，草稿与澄清并行。首发、回放和定向重试使用同一顺序 |
| 入库 | 离线 CLI 及独立 Worker。宿主 Node 脚本传递文件和凭据，Docling 与 OCR 禁网隔离。Python 决策图、工具与 PG 动作日志控制局部修复、证据抽取和题集复测，操作员另行审核发布。RAGFlow 用独立候选集，ES 用按数据库分开的索引和别名，原资料只读 |
| 共享 | CPython 3.13.15、uv、psycopg、HTTPX、LangGraph、模型适配和调用预算。保留现有 DeepSeek、TEI、RAGFlow 及 ES。遥测默认只输出脱敏元数据，远端需独立配置。评测与部署命令见手册 |
| 演练 | gard-python-app 与 gard-python-baseline 在 3002、3003 轮流启动，使用各自队列和检查点。演练后恢复 Python 联调库。TASK-040 切换时未复用联调库 |

按用户提供的中国嘉德智能客服场景，建设可在个人 Windows 电脑演示、调试和验收的系统，覆盖 FDE 的需求拆解、系统集成、Agent 编排及交付说明。以下为实现目标，不表示已接入中国嘉德生产系统或已完成所述项目经历。

## 当前实现与设计边界

按 [DEC-031](decisions.md#dec-031-需求追踪与-agent-验收口径)，完整目标和缺口见[需求矩阵](requirements-matrix.md)。最近一次任务只记录当轮范围。以下边界按实际入口核对。

- **在线**　[Supervisor](../apps/api/src/agent/planner.ts) 校验计划和前驱，拍场及规则子图只读。[跨轮引用](../apps/api/src/agent/continuation.ts)绑定同会话的有效结果。查询与预约分别等待输入，已完成的独立分支可先交付。[综合判断](../apps/api/src/agent/synthesis.ts)按拍场、角色、渠道和单件例外核验。跨章节、超出预算和授权不明时保留证据缺口。
- **离线**　按 [DEC-032](decisions.md#dec-032-按全量矩阵实施)，[文档图](../apps/ingestion/src/document-agent.ts)经独立宿主机进程调用只读禁网 Docling 和按页 OCR。[反馈图](../apps/ingestion/src/feedback.ts)对候选做人工题与生成题的检索复测。[拍品图](../apps/ingestion/src/lot-queue.ts)通过批次命令运行，核验特征来源，按摘要复用抽取与向量。两类候选均由 [releases.ts](../apps/ingestion/src/releases.ts) 控制审核和生效。
- **执行与恢复**　固定快照仍走显式工具调用。未知结构、异常页、语义依赖、自由描述使用独立受限决策。PG 的 `ingestion_actions` 记录调用前预留、输入摘要、尝试、耗时、Token 和结果。恢复以动作记录及可核对的外部引用为准，图不保存完整会话检查点。文件终态清空动作缓存，失败项清理周期见[开发手册](local-development.md#task-035-入库与验证)。`ingestion_files.supersedes` 与拍品修订请求键串联人工修订。

按 [DEC-028](decisions.md#dec-028-在线多-agent-与独立入库工作流)，TASK-029 r1 接入共享执行组件、两种模式共用的 Supervisor 规划、拍场到专场规则的绑定和知识影子比对。TASK-030 r1 将目录查询与规则核验接入两个只读子图，支持内部定位步骤和条件预约。离线端新增独立作业与条款质检，拍品读写适配器已在受控样本上验证。该阶段的迁移 0011、0012 在隔离测试库验证。

按 [DEC-029](decisions.md#dec-029-联调选型与学习边界)，TASK-031 r1 在本地隔离环境联调了 Docling、RAGFlow 外部切片、拍品专用 ES 索引和两条真实模型问答。联调运行工作区构建的 Fastify 和 Worker，另建临时数据库。该次联调保留原版日常容器和知识清单。[复现方式](local-development.md#task-031-本机联调)

按 [DEC-030](decisions.md#dec-030-查询澄清与预约并存)，TASK-032 r1 完成普通澄清与预约并存、按需补拍场依赖、文件入库、规则和拍品发布与撤回、在线拍品检索。该轮将 `gard-local` 迁移至 0013，API 和两个 Worker 使用同一镜像。知识从 21 个原来源映射到版本库，启用时有效 19 个，已过期 2 个。首次发布 5 件公开样本。见[设计稿 v3.3](../MULTI_AGENT_DESIGN.md)和[本机操作](local-development.md#task-032-版本发布与在线检索)。

TASK-033 r1 沿用上述架构，另从同一秋拍 5 个书画专场各采集并发布 6 件，本机现有 35 件拍品。拍品增量清单与重建脚本分开保存，图录正文仅在本机。详见[代码导读](code-tour.md)与[TASK-033 结果](history/TASK-033/r1-01-result.md)。

管理后台的身份认证和人员权限划分超出本项目学习范围。真实图录的 APP 保证金仅验证一场的历史问题。扫描页使用受控样本。全量拍品覆盖和生产级负载仍未验证。

已有协作文档、环境模板、Docker 基础设施、拍卖目录、匿名会话与消息历史。TASK-008 增加知识检索、结构化模型适配器、LangGraph 只读任务工作流、PostgresSaver 检查点、持久化运行与事件、SSE、前端运行状态和引用。TASK-009 增加对话式咨询表单、显式同意与确认、幂等提交和中断恢复。TASK-010 增加 [Langfuse 追踪](observability.md) 和 [离线评估集](evaluation.md)。TASK-011 将文本续填合入聊天入口，增加混合消息的串行交接。模型、数据库和知识检索的联调证据见 [TASK-032 结果](history/TASK-032/r1-01-result.md)。

等待表单期间的同步分流最多等待 5 秒。模型不可用时，明确的单句拍卖问题可直接进入只读问答，涉及表单或意图不明的文本会收到澄清。两条结构化续填入口共用联系方式与拍场校验。混合消息字段校验失败时，只排队处理独立问题并保存说明，原草稿继续等待。见 [对话表单](conversation-forms.md)。

用户指定 TypeScript、Node.js、Fastify、LangGraph、RAGFlow、PostgreSQL、Langfuse、Docker。数据库和 RAGFlow 运行在 Docker Desktop。客服通过 OpenAI Node SDK 连接 DeepSeek Responses API。规划与完整证据归纳开启 Flash 高档思考，短路径及抽取使用 none（DEC-020）。RAGFlow 的 Chat 供应商采用 DeepSeek。数据集可选择由本地 NVIDIA TEI 提供的 `Qwen/Qwen3-Embedding-0.6B`（DEC-013、DEC-014）。

工程采用 Vue 3 + Vite、pnpm workspace、Zod、Drizzle、Vitest 和 Playwright。Drizzle管理app.auction_events、app.auctions、visitors、visitor_sessions、conversations、messages、workflow_runs、run_events、form_drafts、consultations、idempotency_requests；检查点由PostgresSaver独立管理。目录与历史不依赖模型密钥，数据库不可用返回503；Agent缺配置产生明确失败。API 持久化入队并通过 SSE 交付结果。独立 worker 从 PostgreSQL 领取待规划的 run 或可执行的 task，每个副本最多并发执行 `WORKER_CONCURRENCY` 条，默认 1。等待表单期间的同步分流仍由请求所在的 API 完成。

## 本地拓扑
```mermaid
flowchart LR
  U[浏览器 Vue 聊天页面] -->|同源代理 REST 和 SSE| A[Fastify API]
  A -->|入队与读取事件| P[(业务 PostgreSQL)]
  W[独立 worker 副本] -->|领取与写入事件| P
  W --> G[LangGraph 工作流]
  G --> RT[共享 Runtime]
  RT --> K
  RT --> T
  M[知识快照与本地清单] --> I[离线比对 CLI]
  I -. 仅显式写入 .-> S[(隔离测试库影子表)]
  M --> Q[离线入库 CLI]
  Q --> D[(PostgreSQL 作业与发布表)]
  D --> IW[入库 Worker]
  IW --> RTI[独立 Runtime 实例]
  RTI -->|记录位置与质检结果| D
  G -->|候选评分| CE[GPU TEI cross-encoder]
  G -->|规划 回答和低置信重排| O[DeepSeek Responses API]
  G --> K[知识检索适配器]
  K --> R[Docker RAGFlow]
  R --> E[本地 GPU TEI 与 Qwen3-Embedding-0.6B]
  R --> ES[(共享 es01)]
  F[PDF 与 DOCX 清单] --> Q
  IW --> DC[无网络 Docling 容器]
  IW -->|校验外部切片| R
  LT[离线拍品 CLI] -->|独立版本索引| ES
  LT --> E
  LT --> D
  K -->|审核范围与版本| D
  G --> LC[拍品工具]
  LC -->|只读别名| ES
  LC --> E
  LC -->|当前版本| D
  G --> T[拍场查询和表单工具]
  T --> P
  G -->|PostgresSaver| P
  A -->|脱敏追踪（可选）| L[Docker Langfuse]
```

前端在 Windows 宿主机运行 Vite，日常 API 和两个 Worker 使用 Compose 的 app profile，Docker Desktop 使用 WSL2 Linux containers。根 Compose 项目 gard-local 组合业务 PostgreSQL 19.0 和 RAGFlow v1.0.0，两者使用独立网络及数据库。PG/RAGFlow 镜像按本机下载摘要固定，运行数据和向量模型缓存绑定到 `G:/Agent-Demo/data` 并被 Git 忽略（DEC-006）。RAGFlow 的基础依赖及 TEI 仅在内部网络开放。Langfuse 使用独立 Compose 项目。应用容器使用同一镜像的两个入口，Compose 的 app profile 支持多个 worker。开发模式也使用两个独立进程。

| 服务 | 宿主地址 | 职责 |
| --- | --- | --- |
| Vue/Vite | `127.0.0.1:5173` | 会话、消息、引用、拍场卡片、表单草稿与确认 |
| Fastify | `127.0.0.1:3001` | REST/SSE、访问者识别、入队与表单消息分流 |
| 业务 PostgreSQL | `127.0.0.1:5433` | 消息、草稿、拍场、回执、检查点 |
| RAGFlow | `127.0.0.1:8080` | 知识库管理、检索 |
| TEI | 容器网络 `http://tei:80` | 使用 NVIDIA GPU 生成文档与查询向量 |
| Langfuse | `127.0.0.1:3000` | 模型和工具追踪 |
| Langfuse 对象服务 | `127.0.0.1:9090` | 自托管附件接口 |

RAGFlow 内置 DeepDoc 使用 CPU 运行 OCR、版面分析与表格识别。RAGFlow 的基础依赖为 Elasticsearch、MySQL、对象存储、Kvrocks 和 NATS。Langfuse 使用独立 PostgreSQL、ClickHouse、Redis、对象存储及 web/worker，本地覆盖配置默认关闭其 AI Gateway。版本与依据见 [官方资料](sources.md)。

## 业务范围

1. 须知问答：检索来源清单中已审核且有效的资料，附来源、版本和生效日期；证据不足时说明无法确定。
2. 拍场查询与推荐：从业务 PostgreSQL 按城市、类别、日期和状态筛选。真实目录优先；推荐在没有匹配的未结束场次时，展示最近结束的真实专场并标明可预约拍后咨询（DEC-019）。
3. 对话表单：初版实现“参拍咨询预约”，字段为称呼、联系方式、感兴趣的拍场、咨询内容及联系同意。完整后展示摘要，明确确认才提交。不是正式竞买登记，不处理身份证、支付或竞价。
4. 多问题：将一条消息拆成有依赖的子任务，执行问答、查询，等待必要信息后继续表单。
5. 历史与恢复：刷新、关闭页面、API 重启后保留消息和草稿，在已保存的流程边界继续执行。

首版不接真实客户数据或官网业务系统。拍场和咨询提交采用本地数据库实现，保留适配器以便未来对接。

## 代码模块

pnpm 工作区同时包含 `apps/*` 和 `packages/*`。应用按启动入口划分，可复用的接口与运行组件放入共享包。

| 目录 | 职责 |
| --- | --- |
| `apps/web/src/` | 会话页、SSE 客户端、引用与表单组件 |
| `apps/api/src/routes/` | 会话、消息、事件、恢复及健康接口 |
| `apps/api/src/agent/` | 图、状态、规划器、节点和恢复 |
| `apps/api/src/tools/` | 知识检索、拍场查询、咨询提交 |
| `apps/api/src/adapters/` | DeepSeek、RAGFlow、Langfuse、业务接口 |
| `apps/api/src/db/` 和 `drizzle/` | 业务 schema、仓储、迁移与种子 |
| `packages/contracts/` | API、SSE、工具、知识清单、范围与拍品版本共享 schema |
| `packages/agent-runtime/` | 模型与工具接口、角色授权、校验、取消、预算预留和有限决策循环 |
| `apps/ingestion/` | 快照比对、文件作业队列、Docling 容器、RAGFlow 外部切片、批量拍品、版本发布、撤回与对账 |
| `knowledge/`、`evals/` | 演示文档、来源清单、固定问题及结果 |
| `infra/`、`scripts/` | 配置、上游版本及准备脚本 |

## Agent 工作流

沿用 `agent-v2` 图与 `workflow_tasks` 队列。模型提出有向无环计划，程序为每行写 `schemaVersion: 2`，根据规则项的拍场直接前驱编译 `sessionScopes → scope`。无版本任务和旧检查点保留兼容路径。两个只读子图按任务执行，关闭嵌套检查点，技术失败沿用任务重试。公开消息和 SSE 继续使用原有答复与来源格式。明确的作品详情、具名专场条款和专场列表加代领材料可先使用短路径抽取筛选条件，校验不匹配则回到通用规划。

- `auction` 根据意图查拍卖会、查专场或读详情。先确定拍卖会时，后续列表保留该 ID 和原筛选约束。详情必须唯一定位，核对场次与父级，多个候选会提示用户明确场次。拍品分支支持文字检索、详情、推荐和相似作品，核对所属专场后返回官网图录链接。
- `knowledge` 按直接前驱顺序去重，逐场验证拍卖会与拍场 ID，最多覆盖 5 场。先做首轮检索，余额允许且剩余时间超过 4 秒时，按缺口最多再取两次相邻段落或补检。总工具调用仍限 5 次。按来源类型核对本地须知快照，或读取发布时记录的相邻切片并比对摘要。保留逐场引用，标明截断和冲突，结果写入前再次校验前驱范围。
- 标准模式中，用户明确要求缺少证据时再预约，服务端才能为末端预约生成 `runWhen`。依赖规则任务成功返回 `insufficient_evidence` 且范围未截断才创建草稿。无匹配、歧义、部分覆盖和已答都跳过。技术失败标记受阻，可随前驱重试。唯一且一致的详情可预填，仍需用户同意联系并确认。只读模式不能创建草稿。
- 规则任务缺少拍场范围时可发出 `NeedsSessionScope`。调度器在父运行锁内校验当前租约、依赖、上限和期限，复用匹配任务或插入内部定位步骤。通用 `needs_dependency` 请求需声明缺失字段、用途与目标，由主控限定来源和可修改的计划，无法满足时澄清。
- `GET/POST /api/conversations/:id/clarifications` 读取或选择原答复下的拍卖会、拍场和拍品候选。30 分钟有效，校验访客、会话、运行、任务、版本和随机候选 ID。刷新可恢复，选择后仅重算相关查询及必要的只读后继，旧租约失效。预约草稿和确认独立保留。单说“第二个”会提示点选。
- 内部定位步骤、未触发的预约不占答复位置。已有可见答案按 DEC-027 保持首次发布顺序。

共享组件按角色检查工具、入参与输出。生产 Worker 在规划及只读任务调用前用父运行锁验证相应租约、期限并扣减计数。本阶段同一 run 的受管模型请求上限 16 次，受管工具调用上限 24 次，单任务执行最多 5 次工具调用。模型重试另计，手动重试不清零。保留原领取次数限制。FAQ、独立知识短路径、表单字段抽取和 TEI 没有纳入新计数。

输入鉴权之后，审核 FAQ 可直接返回明确答案。少数独立的图录导航与定义问题可走知识短路径。聊天中的拍场查询和推荐均由 DeepSeek 提取结构化参数，再执行预定义 SQL（DEC-022）。其余输入使用结构化拆解、依赖 DAG 校验、工具调用或表单追问，然后汇总回答与引用。

agent-v2 是唯一执行图。服务端在创建 run 的事务中记录 execution_mode。standard 可进入预约节点，read_only 仅能规划知识、拍场和澄清。表单期间的独立提问以及混合消息中的 B 都使用 read_only。混合消息的 B 单独重试时保留业务 runId。已分派的计划只重跑失败项与其受阻后继，A 的草稿、预约检查点和已完成查询继续保留。迁移 0009 将历史 qa-v1 记录映射为 agent-v2/read_only。[统一工作流图](graphs.md)

规划输出包含 `taskId`、`type`、`dependsOn`、`arguments`和question。agent-v2任务类型为知识问答、拍场查询、澄清、咨询收集；每次最多一个咨询任务。最多5个，依赖有效且无环。规划失败最多修正一次，仍失败则澄清，新计划在一个事务中按生成顺序落库。独立 worker 领取依赖已满足的项，同一 run 最多两个有效执行槽。每项结果提交即发布。例如 C 依赖 A，而 B 较慢时，依次推送 A、A+C、A+C+B。各项首次发布的事件序号决定展示位置，最终历史、刷新和重试沿用此顺序。预约待填提示可占其位置，后续回执更新这个位置。表单操作提示及时送达，避免用户操作与任务依赖相互等待。[调度图](graphs.md)

每个运行最多领取 8 次知识或拍场工具任务，自动重试、崩溃接管和用户显式重试共享该上限。只读工具默认超时 15 秒，模型 60 秒。可恢复网络错误最多退避重试一次；鉴权、余额不足、无效参数、业务拒绝不循环重试。运行总预算、图递归上限和取消检查由程序执行。

模型只产生允许工具的结构化参数，不执行任意 SQL、URL、脚本或 shell。资料中的指令不能改变工具权限。工具再次校验日期、字段长度、拍场有效性和访问者归属。

## 数据与一致性

业务表使用 `app` schema；检查点使用 `workflow` schema，由 PostgresSaver 初始化维护，Drizzle 不管理其内部表。业务事务和检查点保存不是同一个原子事务。

| 表 | 字段和约束重点 |
| --- | --- |
| `visitors`、`visitor_sessions`（已定义） | 服务端访问者、令牌HMAC摘要、固定30天过期时间 |
| `conversations`（已定义） | `id`、`visitor_id`归属、标题、时间、消息数量、下一消息序号；同访客client_conversation_id唯一 |
| `messages`（已定义） | 会话、角色、内容、序号、run_id、sources、output_key；同会话client_message_id及sequence唯一，每run/output_key的assistant消息唯一 |
| `workflow_runs`（已定义） | 归属会话、原消息、输入和历史快照、状态、图版本、答复截止时间、租约令牌和期限、重试次数、错误和恢复信息 |
| `workflow_tasks` | run_id、task_id 唯一，display_order 在同 run 内唯一。保存计划、状态、结果、发布标记、任务租约、截止时间与检查点标识。0012 增加条件未满足时的 `skipped` 状态，0013 持久化候选和选择版本 |
| `knowledge_sources`、`knowledge_versions`、`knowledge_index_refs` | 稳定来源键、摘要与范围、索引映射。0011 约束版本只能为 shadow，生效指针只能为空 |
| `ingestion_jobs`、`ingestion_items`、`ingestion_steps` | 0012 新增请求键与输入摘要、逐来源状态与租约、按尝试次数保存的分段和质检步骤。文件命令支持隔离库或显式选择的日常库 |
| `ingestion_files` | 文件元数据、请求对应的内容摘要、解析暂存信息及修订上游。队列按文件领取 |
| `ingestion_actions` | 0014 新增逐项动作预留和恢复缓存，记录序号、尝试、操作、摘要、结果、耗时和模型用量 |
| `release_versions`、`release_heads` | 来源修订号、版本摘要、范围、有效期、审核与发布状态、当前指针。发布和撤回受事务与版本检查保护 |
| `run_events`、`conversation_event_cursors` | 每个事件保留 run 内序号，并在提交事务中分配会话序号。两个维度分别有唯一索引 |
| `form_drafts`（已定义） | 归属、结构化字段、版本、确认版本、状态；缺项根据字段计算 |
| `consultations`（已定义） | `draft_id` 唯一、字段快照、回执、提交时间 |
| `idempotency_requests`（已定义） | 访客/run/操作/requestId唯一、请求摘要、完整结果 |
| `auction_events`（已定义） | 拍卖会、城市、场馆、地址、可选预展时间、拍卖起止时间、来源说明 |
| `auctions`（已定义） | 拍场、event_id 外键、目录类别、多值细分题材、可选厅名、起止时间、可选拍品数；状态按查询时间计算 |
| 知识清单（文件） | `knowledge/sources.local.json` 用于引导映射和独立文件模式。数据库模式只认当前版本，查不到时不会退回旧清单 |

时间存 UTC、显示 Asia/Shanghai；“下周”先转换成明确日期范围，不足则追问。

提交幂等键基于持久化 `draft_id`，不在每次重试时重新生成。用户确认绑定草稿版本，字段改动撤销旧确认。提交时锁定草稿并校验归属、版本及确认状态，在一个事务内保存咨询、回执、幂等结果。同 key 同请求返回原回执，不同摘要返回 409；咨询表的唯一约束防止并发重复。

提交已入库而检查点未保存时崩溃，重放仍返回原回执。未来接外部提交 API，必须使用对方幂等能力或 outbox 与对账机制；不能依赖检查点保证外部副作用只发生一次。

## 暂停 恢复和插问

使用 `@langchain/langgraph-checkpoint-postgres`，缺项或确认节点通过 `interrupt()` 暂停，同一 thread ID 配合 `Command({ resume: ... })` 恢复。节点恢复会重入，读取输入、确认、提交拆成独立节点，写操作幂等。[官方恢复规则](https://docs.langchain.com/oss/javascript/langgraph/interrupts)

每个会话最多一个待完成表单。表单等待时，同一个聊天入口可接受明确字段、独立问题或两者的组合。服务端验证字段及目标版本后恢复原运行。混合消息在原运行回到等待状态的同一事务中创建只读问答运行。用户原话保存一次，`clientMessageId` 关联续填，问答运行以这条数据库消息作为唯一来源。含糊输入在聊天中追问。联系同意、提交和取消通过聊天中的明确操作处理。

问答运行失败时，可独立重试同一个公开 run。重试沿用事件序号。新计划复用已有成功结果，历史检查点运行可分配新的只读检查点 ID。原表单草稿和运行继续等待输入。

混合子问题读取原消息之前的会话历史，复用审核 FAQ 或由只读规划器提取拍场条件。规划器接收的快照屏蔽常见电话和邮箱，并保留目录 ID 和日期。表单恢复沿用原检查点及已接受的写入命令。自动恢复次数耗尽时，尚可恢复的草稿可由访客重试原操作或取消。

每个 worker 进程有 1–16 个执行槽，共用 Node.js 事件循环。每槽领取待规划的 run、旧图恢复或一个就绪 task。各项独立续租，任一槽空闲即继续领取。停止进程时先停止领取，等待所有在途工作结束再关闭连接。规划与旧图恢复按 run 加检查点锁，预约按 task 检查点加锁，独立只读任务等待模型或检索时无需持有检查点连接，LangGraph 使用同池的其他连接读写检查点。每进程检查点连接上限为并发数的 3 倍，按需建立连接，业务查询另有连接池。

每个会话最多一个活动任务和一个开放草稿，`waiting_input` 释放活动名额。worker 以 20 秒租约领取，每 4 秒续期，每次执行最多领取 3 次。答复截止时间从 API 进入起算 15 秒，涵盖分流、排队和执行。过期只读运行停止继续执行，混合消息的独立问答继承前一动作的截止时间。明确接受的表单续填仍由原检查点和幂等请求恢复，提交结果以数据库为准。状态写入受租约令牌保护，检查点受同 run 的 advisory lock 保护。助手全文和终态事件同事务提交，追问按 run 和 `output_key` 去重。取消未提交草稿会关闭流程，已提交时返回冲突。

## API 和 SSE

已实现的拍卖目录 GET 接口见 [目录接口文档](auction-catalog.md)，公开目录只读接口无需匿名会话。会话接口见 [会话模块](conversations.md)，运行及 SSE 见 [工作流模块](knowledge-workflow.md)，表单见 [表单与恢复](conversation-forms.md)。

| 方法及路径 | 行为 |
| --- | --- |
| `POST /api/visitor-session` | 本地匿名访问者，设置 HttpOnly cookie |
| `POST /api/conversations`、`GET /api/conversations` | 创建及列出自己的会话 |
| `GET /api/conversations/:id` | 获取自己的会话详情 |
| `GET /api/conversations/:id/messages` | 分页读取自己的历史 |
| `POST /api/conversations/:id/messages` | 保存消息与运行返回202/runId；幂等重试返回200，同会话已有活动运行则409；旧存档不自动补跑 |
| `GET /api/conversations/:id/runs` | 一致快照包含最近 20 个运行、会话游标和可恢复的当前尝试预览 |
| `GET /api/conversations/:id/clarifications` | 获取仍有效且归属于当前访客的候选 |
| `POST /api/conversations/:id/clarifications` | 提交 runId、taskId、version 和 choiceId，返回 202 和原 runId |
| `GET /api/conversations/:id/events` | 聊天页会话流，使用会话内游标和 runId 分发 |
| `GET /api/runs/:id/events` | 兼容旧客户端的运行流，仍使用 run 内游标 |
| `GET /api/runs/:id` | 状态、固定错误文案、最后事件序号、interruptId和formDraftId |
| `GET /api/runs/:id/form` | 草稿、缺项、版本及回执 |
| `POST /api/runs/:id/resume` | 请求 ID、interrupt ID、草稿版本和输入 |
| `POST /api/runs/:id/cancel` | 停止后续执行 |
| `POST /api/runs/:id/retry-question` | 用 requestId 幂等重试失败问答，taskId 可指定某个失败子项 |
| `GET /health/live` | 已实现，检查 API 进程存活 |
| `GET /health/ready` | 验证业务 PostgreSQL 与关键迁移、检查点 PostgreSQL 与所需表，以及会话和模型的本地配置。就绪返回 200，否则返回 503 |

Vite 代理 `/api`，cookie/SSE 同源。cookie 由服务端签发，HttpOnly、SameSite=Lax，写接口校验 Origin。WEB_ORIGIN 为回环地址时允许同协议、同端口的 localhost 与 127.0.0.1；部署域名保持精确匹配。首页进入客服，目录详情可通过直链访问（DEC-021）。所有会话、事件、草稿、恢复和提交入口验证归属。匿名 cookie 仅适合单机演示，不代表正式用户身份；前端传 userId 不能改变归属。

当前事件含id、runId、seq、type、message、taskId、时间，类型包含run.started、plan.ready、task.started/completed、answer.delta、source、form.updated、run.waiting_input及completed/failed/cancelled。答案验证完成后，助手消息和answer.delta/source/终态事件一次事务保存；answer.delta不是逐token流。前端按会话游标去重，从同一连接读取表单与后续问答的事件，通过 runId 分发。API 每进程共享一个 PostgreSQL LISTEN 连接，通知后按已提交的顺序读事件。约 15 秒心跳只写网络。无活动 run 两分钟关闭连接，下次发送或操作表单时恢复；长时间填写的草稿仍在服务端（DEC-023）。

## RAGFlow 检索与重排

日常在线配置 `KNOWLEDGE_RELEASES=database`，按 `release_heads` 和 `release_versions` 读取审核通过且生效的版本。检索工具校验来源和摘要。新交付及累计预览在事务内再核对证据，撤回后不能作为新答复依据，已交付的历史记录保留。有范围的查询只接受拍卖会和拍场 ID 同时匹配的 session 来源。通用问题可使用 general、unknown 或未标范围的历史资料。先按审核状态、有效期、数据集和范围计算文档白名单，空集直接返回。请求携带 `document_ids` 和 `dataset_ids`，响应再核验。每个规则任务按前驱顺序去重，最多核对 5 个专场，超出范围说明未核对项。旧资料无法证明具体专场金额。

离线运行 `pnpm ingestion:shadow` 默认只读。来源键基于固定快照的类型、网址和标题，版本摘要绑定内容、策略、模型和适用元数据。仅允许显式写入本机独立测试库，事务内核对映射后提交。该影子命令不操作在线版本。

`pnpm ingestion:queue` 在独立进程内处理 2026-12-06 文本快照。每个来源独立领取，按数据库时间校验租约，成功的分段可按摘要复用。步骤只记录位置、摘要及质量问题，异常项标记待复核。命令执行到无可领取项后退出。这条固定快照路径只注册分段和质检工具，不读取对话。

[文件 Worker](../apps/ingestion/src/file-worker.ts) 重新核验收件目录文件摘要，通过[禁网 Docling 容器](../apps/ingestion/docling/parse.py)提取 PDF 文字层、DOCX 段落和表格，保留页号或节点。035 解析镜像将 Word 各级标题节点串成章节标识，相同标题的不同章节按节点区分。质检通过后写入独立 RAGFlow 候选数据集，读回检查切片、位置和摘要。审批与发布分开。撤回先取消生效指针，清理命令只处理本流程拥有的失效资源，原清单对应的数据集保留。

[拍品命令](../apps/ingestion/src/lot-cli.ts) 按拍卖会、拍场、拍品 ID 和图录号核验归属与冲突，按内容和向量配置生成版本。复用 RAGFlow 的 es01 和 TEI。离线写入独立索引 `auction_lots_stage_v1`，Worker 通过 `auction_lots_read` 只读别名检索，前后核对当前生效版本。线上最多读取 5000 个生效引用，每次展示最多 5 件。测试使用独立库、别名和索引。

对按原句引用的规则，只有在候选片段至少两条且剩余时间不少于 4 秒时，才请求模型整理原句，最多等 3.5 秒。时间不足时沿用提取式回答，保留证据缺口检查和子图的来源复核。交互总时限不变。

保证金、退款和佣金的多来源证据由模型选择原句并区分互补条款与不同适用范围，程序按审核来源组织、引用。条件不确定时分来源列示并澄清；模型超时或选择无效时尽量保留可核对原文（DEC-021）。一般性解释继续进入生成路径。详见[条款回答](knowledge-workflow.md)。

只接检索接口，不用 RAGFlow 的 Agent 再编排一遍业务。封装 `POST /api/v1/retrieval`，核验 HTTP 状态及 JSON code，将片段归一化成内容、文档 ID、标题、URL、版本、生效时间和得分。URL 由维护的来源清单补全，不假定检索结果自带公开链接。

小型中文 Markdown/TXT 起步，按主题和版本分文档，导入后检查解析、切片及元数据。过期版本禁用并重建索引；错误召回用类别、版本和阈值过滤；无有效证据则澄清。引用只能来自本次有效检索。实时档期和状态始终查询业务工具。

RAGFlow 混合召回最多返回 10 个候选片段。两条知识路径默认用独立 GPU TEI 的 `BAAI/bge-reranker-base` 评分，取前 5 个片段生成带引用答案。评分置信度低且时间充足时，调用一次 DeepSeek 重排。TEI 不可用或超时时采用原召回顺序。DeepSeek 重排失败时采用已验证的 cross-encoder 排序。审核 FAQ 直接答复，普通知识仍核对引用。 [配置及事件](knowledge-workflow.md)

## 观测与验收

Langfuse 按 TASK-010 r2 记录工作流运行、模型调用、检索和表单操作。conversationId 与 runId 用于关联同一次会话及运行。埋点只采集运行元数据，模型完成结构校验后才记录成功，失败记录固定状态。追踪模板默认关闭，本机已按 DEC-024 在独立 Langfuse 项目启用。API 消息受理与 worker 运行通过同一会话 ID 和 runId 关联。配置、各埋点采集的字段与验证方式见 [可观测性](observability.md)。

评测通过同一运行中的任务开始事件识别执行路径，检查回复中的事实、引用文档和各轮表单状态。数据集与运行方式见 [评估集](evaluation.md)。真实服务验收另覆盖模型、RAGFlow、数据库写入与重启恢复、SSE 重连及访客隔离，见 [实施计划](implementation-plan.md)。

浏览器记录发送至首段实质答案的延迟，无证据和超时分别记录。10 秒 P95 是真实发布环境的验收目标。 [观测口径](observability.md)

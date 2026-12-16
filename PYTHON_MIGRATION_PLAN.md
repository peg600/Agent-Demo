# 嘉德智能客服后端 Python 迁移计划

> 2026-12-16 · [DEC-036](docs/decisions.md#dec-036-python-日常切换与时延分析) 授权推送独立 Python 分支并执行第 6 节本机日常切换。[本轮结果](docs/result.md)与[运维手册](backend/README.md)记录现状。下文及示例中“本轮”是首轮历史限制，原 main 和旧数据保留。

2026-12-16 · 设计稿 v2 · 源码基线 `db02cf6` · 架构 v38 · 设计 v3.3 · PostgreSQL 0014

**目标**　将 HTTP API、在线 Worker、轻量 Agent Runtime、离线入库和评测迁到 Python。保留 Vue 3 客户端和现有测试语料。采用一次性停机切换，新系统从空会话开始。旧运行记录不导入新库。本轮按 [DEC-034](docs/decisions.md#dec-034-python-并行迁移与首轮范围) 仅授权 M0～M1，不清理源数据。

**先做的验证**　用 Python 从隔离数据库读取已发布拍品和规则，验证《有余图》图录 2608 与一条有效规则的引用。这个验证会比重写全部 API 更早发现索引 ID、摘要和发布版本不兼容的问题。首轮只执行 M0～M1。

## 0. 保留 Node.js 基线，隔离 Python 工作区

- 本次只在 `main` 提交说明书与本计划，打 `node-v1.0` 标签。原工作区继续运行 Node.js。由该标签建立 `codex/python-backend` 和独立 Git Worktree，在新工作区的 `backend/` 下实施。各阶段分别记录提交、对应矩阵、测试与缺口。保留 Node 源码、可用镜像和可复现的依赖版本。
- 采用项目级 CPython 3.13 和 uv，提交 `.python-version`、`pyproject.toml` 与 `uv.lock`。环境放在独立工作区，保留系统 Python 3.14 及原 Docling/OCR 容器。不得把本地凭据、真实资料或运行数据复制进版本库。
- 隔离须落实到运行资源。保留 `gard-local` 以及 5173、3001 和原业务库。Python 使用 `gard-python`、独立 PostgreSQL 实例、独立凭据与卷，预留 5174、3002。前端对比使用不同浏览器上下文以隔离 Cookie。M0 的 Node 回放也用独立的空库，禁止共享任务队列、检查点或运行中的应用容器。
- M0～M1 只读核对旧 PG、RAGFlow、ES，外部服务不可用时如实标记阻塞。后续写入使用独立数据集、临时索引与别名，禁用指向原资产的清理路径。不得套用原工作区的 Compose 默认项目名、镜像标签或数据挂载。

## 1. 新范围降低了哪些风险

| 可省略 | 仍需保持的行为 |
| --- | --- |
| 转换旧 JS 检查点、恢复旧中断和旧表单 | 新 Python 会话在重启后能恢复，草稿变更撤销旧确认，重复提交只产生一张回执 |
| 转换旧消息和 SSE 游标，续接历史浏览器连接 | 新会话支持完成即展示、按首发顺序回放、断线续传和单项原位重试 |
| 旧任务与新任务混跑、跨语言租约接管 | Python 多 Worker 抢占、续租、过期恢复、取消、并发限额与失败隔离 |
| 导入旧执行日志、动作缓存、幂等历史 | 新作业去重、从已确认步骤恢复、外部写入超时后对账 |
| 跨版本用户会话兼容与不停机发布 | 保留目录、知识发布状态和有效索引，切换失败可回到旧应用及原始数据 |

学习项目允许重置历史状态，切换风险显著降低。重写工作量降幅较小，主要成本仍在行为重现和验证。旧代码仅用作对照，禁止两套 Worker 同时消费同一业务队列。

## 2. 数据边界与可复现基线

实施前核对[数据与一致性](docs/architecture.md)、[发布读取](apps/api/src/adapters/knowledge-releases.ts)、[拍品查询](apps/api/src/adapters/lot-search.ts)、[离线发布](apps/ingestion/src/releases.ts)及[迁移 SQL](apps/api/drizzle)。以白名单导入全新目标库，未识别的数据先列出归属，不批量清空旧库。

| 处置 | 范围与核对方法 |
| --- | --- |
| 原样复制目录 | `app.auction_events`、`app.auctions`。保留 ID、归属、时间、题材和来源，核对总数及逐条摘要 |
| 保留测试知识的发布关系 | 对选中的拍品与规则来源，复制 `app.release_heads` 和对应的 `app.release_versions`。保留当前指针、修订号、必要的前序关系、审核状态、有效期、范围、`ref`、`metadata.locations` 和摘要。不能把撤回、过期、候选或未批准记录变成已发布记录 |
| 保留外部索引和测试资产 | RAGFlow 数据集、文档、片段 ID 及原始来源，ES 的 `auction_lots_read` 别名、实际索引和版本化文档，模型与维度配置。[目录种子](apps/api/src/db/seeds)、[拍品样本与金标](tests/fixtures/guardian-autumn-2026)、[规则快照](knowledge/README.md)、[评测集](evals)及本地必要原文件均保留。凭据不进仓库 |
| 按用途处理 | `knowledge_sources`、`knowledge_versions`、`knowledge_index_refs` 目前服务于影子比对。先核对是否有唯一来源信息，所需材料归入测试资产，再从快照重建影子数据。数据库发布模式不得回退到旧文件清单 |
| 目标库从空表开始 | 访客、会话、消息、运行、任务、澄清、事件与游标、预约草稿、回执、幂等请求。保留表结构和约束。旧 `workflow` 检查点不导入，由 Python 初始化新检查点 |
| 不带入旧离线执行状态 | `ingestion_jobs`、`ingestion_items`、`ingestion_steps`、`ingestion_files`、`ingestion_actions`。先确认独有原件与生效证据已保留，尤其要区分 `ingestion_files` 中的文件引用和临时执行信息。停用旧清理任务，避免误删共享资源 |

**核对数字**　[2026-12-14 日常库复验](docs/history/TASK-036/r1-01-result.md)曾读取 44 个拍场、5 个专场的 35 件拍品、19 份有效文档和 84 个片段。这些是历史对照值。M0 重新盘点实际库与索引，用同一有效时间和同一来源集合比较。到期差异单列说明，禁止为了对齐数量修改有效期。

**跨语言摘要必须早测**　[拍品契约](packages/contracts/src/lots.ts)按字段解析顺序和 `JSON.stringify` 生成 `contentHash`、`recordVersion`、`embeddingKey`，ES 文档 ID 为 `lotId-recordVersion`。[RAGFlow 适配器](apps/api/src/adapters/ragflow.ts)也核验片段摘要。[动作日志](apps/ingestion/src/action-journal.ts)另有键排序规则。用 Node 导出脱敏的输入、规范化文本和期望摘要，逐项验证 Python 的 Unicode、换行、空值、缺省字段、数字和键顺序。不能用一个全局排序规则覆盖所有场景。引文偏移沿用 JS 的 UTF-16 代码单元和右开区间，用扩展汉字及 emoji 验证位置与截取，拒绝切断代理对。若已有索引不兼容，先修读取和摘要实现，确需重建时写隔离索引验证，禁止直接覆盖原件。

## 3. 目标工程

保留同一仓库。迁移期新增 `backend/`，用 `uv` 锁定依赖。建议以 Python 3.13 的常规 CPython 构建做依赖验证，独立 Docling/OCR 容器继续使用经验证的版本。Vue、Vite、Playwright 继续由 pnpm 管理。

| 现有入口 | 建议目标路径 | 迁移重点 |
| --- | --- | --- |
| [HTTP 路由](apps/api/src/routes)、[共享契约](packages/contracts/src) | `backend/src/gard/api`、`schemas` | FastAPI、Pydantic v2、Uvicorn。保留 camelCase、日期、空值、错误码、Cookie 与 SSE。先保留前端 Zod 校验，再评估 OpenAPI 类型生成 |
| [数据访问](apps/api/src/repositories)、[表定义](apps/api/src/db) | `gard/db`、`gard/repositories` | psycopg 3 异步连接池和参数化 SQL，Alembic 管理新库。复杂领取、事务锁、幂等逻辑沿用现有 SQL 语义，普通 CRUD 可选 SQLAlchemy |
| [共享执行组件](packages/agent-runtime/src/index.ts) | `gard/runtime` | 角色、工具校验、预算预留、超时取消、去重、追踪。保留快速路径与实际模型决策两种模式 |
| [Agent 执行](apps/api/src/agent) | `gard/agents`、`gard/chat_worker` | Python LangGraph、独立在线 Worker、异步 PostgreSQL 检查点。跨 Agent 调度仍由业务队列驱动 |
| [模型及检索](apps/api/src/adapters)、[工具](apps/api/src/tools) | `gard/adapters`、`gard/tools` | 保留 DeepSeek 调用协议、Prompt、结构化输出、RAGFlow、TEI、ES、Langfuse。验证超时、重试、字段和引用语义 |
| [离线入库](apps/ingestion/src) | `gard/ingestion` | 独立 Worker 与批次 CLI，保留固定模板、模型决策、按页 OCR、复测、人工审核和版本发布。复用[隔离解析容器](apps/ingestion/docling) |
| [测试](tests)、[评测执行器](apps/api/evals) | `backend/tests`、`gard/evals` | pytest、pytest-asyncio。迁移直接导入 JS 模块的测试，保留黑盒浏览器场景和金标，改造 Node 进程启动及重启辅助脚本 |
| [镜像](Dockerfile)、[服务与初始化](compose.yaml)、[根脚本](package.json) | Python 镜像、Compose、统一开发命令 | 分开初始化、API、在线 Worker、离线进程。更新配置、健康检查、锁文件、CI 和本机手册 |

**数据库策略**　根据 0014 的实际 PostgreSQL 结构建立可从空库执行的 Alembic 基线，对比列、默认值、外键、索引及检查约束。归档旧 SQL 及种子数据。Python 检查点由独立初始化步骤维护。禁止对空库仅标记已迁移，禁止让两种迁移工具同时接管目标库。同步更新 [ready 检查](apps/api/src/readiness.ts) 对新表、权限和检查点的验证。

## 4. 交给 Codex 的实施顺序

M0～M7 是迁移阶段，沿用[需求矩阵](docs/requirements-matrix.md)的原 ID，不与旧任务编号混用。每次只执行明确授权的阶段。M1 先证明存量可读，M2 完成共享组件后，先用一条真实查询串联 Vue、Python API、Worker、检索与 SSE，验证刷新与断线恢复，记录契约差异。该最小流程不免除 M4、M5 完整验收。随后 M3 和 M4 可以在运行环境隔离时并行。M5 依赖 M2、M4，M6 联合验证后再进入 M7。

| 阶段 | 交付物 | 验收与停止条件 |
| --- | --- | --- |
| M0 固化基线 | 记录实际提交、工作区、旧镜像、版本和指标。导出测试资产清单、目录及发布白名单、摘要金标、请求响应和两类 SSE 回放样例。建立迁移跟踪表 | 对照原 82 项逐项关联 Python 入口、用例与状态。用隔离资源复现旧系统代表场景，列出过期资料、缺件或环境阻塞 |
| M1 新库与只读验证 | 建立 Python 工程、依赖锁、测试库、Alembic 及独立检查点。只导入第 2 节白名单，跑目录、ES 和规则只读探针 | 同一时间点有效对象集合一致。逐件读回 ID、版本和内容摘要，逐文档核对片段映射，定位图录 2608。未批准和已撤回资料不可见。任一差异未解释前不切换 |
| M2 契约与 Runtime | Pydantic 复现业务、任务及结果协议。移植模型和工具的额度、取消、角色隔离、回调与脱敏 | 用原 Zod 解析 Python 样例。非法字段、类型隐式转换、越权工具、重复调用、过期租约和并发竞争最后一次额度均有反例 |
| M3 离线 Agent | 移植文档图、检索反馈图、拍品图、队列、动作日志、审核和发布 CLI。使用独立候选数据集和临时 ES 索引 | 模板直达、未知样本真实决策、异常页局部修复、崩溃恢复、复测未过阻止发布。发布、替换、撤回与清理不触碰原测试资产 |
| M4 在线只读与 Agent | 先完成目录和检索服务，再接 Supervisor、拍场与拍品子图、规则子图和综合判断。确定性路径先测，再做真实模型对照 | 验证多义对象、专场范围、例外、相邻条款、证据缺口、跨轮引用和按需补依赖。用固定候选验证排序和来源，实模按目标与证据判断 |
| M5 新会话与调度 | 接入 HTTP 写入、PG 任务领取、双 Worker、SSE、普通澄清、预约中断和恢复、取消与定向重试 | 新会话重启可恢复。A、B 并行而 C 依赖 A 时允许 A→A+C→A+C+B。刷新顺序稳定，旧令牌不能写回。澄清不改预约，重复确认只有一条回执 |
| M6 联合验收 | 完成 CLI、Compose、浏览器启动脚本、回放、真实服务与联合负载。以相同样本、硬件和并发对比 Node 与 Python | 逐项记录新证据与缺口，独立复核关键事务与 Agent 决策。只跑模拟不能替代真实模型或外部服务验证。存在误发布、重复写入、串会话或关键检索缺失时停止切换 |
| M7 切换与收尾 | 按第 6 节演练后切换到 Python。更新启动、评测、入库、迁移指令和架构文档，确认前端及脚本不再依赖旧后端产物 | 运行验收清单并记录切换与回退结果。仅在 Python 分支验收并获授权后整理被替换入口，长期保留 Node 分支与标签、前端契约、测试样本和独立模型服务 |

## 5. 验收和性能对照

**逐项追踪。** [原矩阵](docs/requirements-matrix.md)中 P1～P9 共 36 项、R1～R4 共 10 项、I1～I8 共 36 项。原有证据只描述 Node 基线。在迁移跟踪表中逐 ID 保存原行为、Python 路径、测试命令、样本、预期、实际、状态和缺口。历史数据不迁移的决定不免除对新会话恢复和新版本更新的验证。若某一验收项只涉及旧运行兼容，标明调整依据与剩余行为，保留原 ID。后续按[协作规则](docs/collaboration.md)维护相应任务和结果。

**高风险路径。** 重点改写[任务调度测试](tests/integration/task-dispatch.test.mjs)、[检查点并发测试](tests/integration/checkpoint-concurrency.test.mjs)、[入库队列测试](tests/integration/ingestion-queue.test.mjs)和[发布测试](tests/integration/release-live.test.mjs)。复用[浏览器用例](tests/e2e)，改造[进程重启辅助](tests/e2e/support/dispatch-restart.mjs)。覆盖以下行为。

- 消息首次受理返回 202，重复请求保持原协议。访客归属、Origin、过期候选、同意与确认版本均校验。旧浏览器遇到失效会话后可以建立新会话，清除应用自身的失效引用。
- 独立任务完成即交付。会话游标与运行游标互不混用。模拟提交后检查点未写成、Worker 崩溃接管、重放和重复确认。新系统能找回原回执。
- 保持现有单轮 15 秒截止时间、同一运行最多 2 个有效执行槽、最多 5 个计划项。分别验证领取、模型和工具配额及计费范围，见[架构 v38](docs/architecture.md)。应用内部不得吞掉取消信号，也不能因语言迁移增加隐式重试。
- 使用《有余图》验证目录归属、鱼数、署名与来源。规则复测覆盖通用、专场、单件例外、缺失、冲突、撤回竞态。发布状态在最终交付事务内再次核验，保留共享锁与版本校验。
- 入库同时覆盖按页 OCR、未知文档分类、受限模型动作、失败项重试与可验证的外部写入。保留模型、工具、预算、候选质量及复测记录。不得将机密信息或完整生产对话写入测试报告。

**双版本功能对照。** 两个版本对同一份脱敏输入分别运行，固定时钟、下游结果和并发，统一比较 HTTP 状态、响应语义、两类 SSE 游标与顺序、来源版本、原文位置、失败和恢复行为。随机标识只在同一条轨迹内归一化。真实模型输出比较目标与证据，记录差异及处置。M0 固化 Node 期望结果，M1 开始比对存量读取，M2 起扩展业务场景。

**性能实验。** 复用[原验证记录](docs/task035-validation.md)中的场景和固定问题。先用可控下游测 API 与调度开销，再用同一版模型、同一份知识和相同并发测端到端。最后叠加批量入库。两端固定总 CPU、内存、连接池上限、Worker 槽数和输出限制，分别记录冷启动与预热后结果、请求量、首个可见结果和完成时间 P50/P95、超时率、吞吐、进程总内存、数据库等待、工具次数、Token、召回质量和每分钟入库件数。真实服务多轮交替测试，不用语言微基准推算项目性能。保留当前业务期限，额外性能阈值在基线实测后讨论。

## 6. 一次切换和回退

1. 日常环境实施前确认备份可读、旧镜像可启动。保留 PostgreSQL 源库、RAGFlow 数据与 ES 索引的回退点。测试期间旧资源只读，所有写入使用隔离资源。不要删除共享卷或整套 Compose 数据。
2. 暂停新请求、发布、清理和离线写入，停止旧应用与 Worker。复核实际数据库、索引、指针和时间，重做最终白名单快照。目标库使用空运行表和全新检查点。验收期间产生的测试写入不能混入最终库。
3. 启动 Python 初始化、API 与两个在线 Worker，验证 `/health/live`、`/health/ready`、前端代理和目录。新建会话验证 SSE、规则引用和拍品详情，在隔离环境复测预约、重启及写入。最后启用离线作业。
4. 若关键检查失败，停 Python 写入，复原原连接配置与旧镜像并复测。回退演练完成前不向共享测试知识发布新版本。若已产生新发布，先对账并保留新资产。失败期间的运行记录可以舍弃。
5. 验收通过后再单独决定默认版本。长期保留可运行的 Node.js 版本。清理旧记录须另行授权，保留可恢复基线和测试资料。本轮不得切换或删除。

## 7. Python 与 Node.js 的技术取舍

| 维度 | 对本项目的判断 |
| --- | --- |
| 业务扩展 | [Python LangGraph](https://docs.langchain.com/oss/python/langgraph/overview) 和 [JS LangGraph](https://docs.langchain.com/oss/javascript/langgraph/overview) 均可编排状态图和子图。能否独立扩容主要看队列、租约、数据库锁、外部服务容量和资源隔离 |
| 在线 I/O | Node 事件循环和 Python asyncio 都适合大量网络等待。SSE 连接、取消、连接池与慢客户端处理都要压测 |
| 本地计算与数据生态 | 常规 CPython 的纯 Python CPU 密集任务可用多进程或释放 GIL 的本地库。Node 可用 Worker Threads 或独立进程。新增加的解析、特征提取、模型实验与离线评估更容易共享 Python 数据工具 |
| 模型推理 | 沿用外部 DeepSeek、TEI、RAGFlow、ES 时，更换宿主语言不会直接加速远端推理。已有 Docling 和 OCR 是隔离 Python 容器，迁移主要改变调用和实验成本 |
| 全栈维护 | 当前 Node 与 Vue 共享 TypeScript 和 Zod。Python 可用 OpenAPI 管理 HTTP 类型，另测 SSE、事件联合类型和运行时校验。两端都要维护独立 Web 构建 |
| 结论 | 已有系统以低改造成本稳定迭代为目标时，保留 Node 在线服务很有价值。需要长期在后端集成本地模型、数据实验及离线评测时，统一 Python 后端更易复用。本文按完整迁移目标编排，不承诺吞吐提升 |

技术参考见 [Node 事件循环](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)、[Node Worker Threads](https://nodejs.org/api/worker_threads.html)、[Python asyncio](https://docs.python.org/3/library/asyncio.html)、[Python 3.13 线程与 GIL](https://docs.python.org/3.13/library/threading.html)、[FastAPI 客户端生成](https://fastapi.tiangolo.com/advanced/generate-clients/)及 [Docling 示例](https://docling-project.github.io/docling/getting_started/quickstart/)。

## 8. 后续 Codex 首轮任务示例

> 请按项目根目录 PYTHON_MIGRATION_PLAN.md 执行 M0～M1。先读取 AGENTS.md、协作文档、设计稿、需求矩阵和当前源码，核对实际工作区。仅在隔离环境建立 Python 工程、迁移基线和只读数据验证，保留旧系统及未提交改动。不要清空日常库、覆盖原索引、切换服务或重置原检查点。输出按 ID 的迁移清单、实际验证证据、差异和下一阶段条件，按项目约定维护任务及结果。

示例只说明任务范围。实际授权与结果以对应分支的任务和交接记录为准。

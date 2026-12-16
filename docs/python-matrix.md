# Python 迁移矩阵 · TASK-038 r1

以 [Node 矩阵](requirements-matrix.md)和 [DEC-034](decisions.md#dec-034-python-并行迁移与首轮范围) 为准。原 ID 及验收行为保留，原实现和历史结果只作对照。下表路径相对于 backend/src/gard，是计划入口。沿用七种状态，整行达标才记已验证。

**执行方式**　样本列引用原测试输入及历史预期，M0 可按 [基线手册](../backend/README.md) 重放。各行后续命令在 backend 下用 `uv run --locked pytest -k <用例>`，用例为 ID 小写并以底线替换连字符，例如 `p1_01`。当前尚无这些完整验收用例。标 M1 的子集从工作树根运行 `node backend/run.mjs test` 和 `node backend/run.mjs verify G:\Agent-Demo`。见[契约测试](../backend/tests/test_compatibility.py)与[数据库测试](../backend/tests/test_database.py)。真实入口为 [migration](../backend/src/gard/migration.py)、[白名单](../backend/src/gard/db/snapshot.py)和[索引探针](../backend/src/gard/probes.py)。[验证记录](result.md)只证明列出的子集。82 项中 12 项部分实现、70 项未实现，均开放。

P1-03、P1-04 和 P9-04 依据 DEC-034 不导入旧 Node 运行。保留原系统回放验证，Python 仍需验证新会话的版本读取、定向重试、回退与进程隔离。

## P1

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P1-01 | §3.1–3.2 两种模式编译同一版本的任务，直接前置项只投影获准的专场字段 | M2 schemas/plan | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 验证两种模式、五场去重与空范围。H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 检查私有投影不外泄 | 未实现 | 未运行，待移植并验证本行行为 |
| P1-02 | §3.1、§6 越权绑定、无效 ID、未知字段和依赖环在执行前被拒绝 | M2 schemas/plan | H35 [dispatch-protocol.test.ts](../apps/api/src/agent/dispatch-protocol.test.ts) 两种模式均在工具执行前拒绝未知字段、无效目标、越权绑定和环，旧协议仅接受兼容形状。 | 未实现 | 未运行，待移植并验证本行行为 |
| P1-03 | §6 旧计划和结果可读，无版本记录不虚构拍场 | M2 schemas/plan | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 读取旧记录。H32 迁移保留合成旧运行。H36 原 15 条运行及检查点数据摘要不变。 | 未实现 | 未运行，待移植并验证本行行为 |
| P1-04 | §6 升级前失败的旧运行可定向重试 | M5 repositories/retry | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 隔离库以 c4c3ac8 调度模块写入旧运行，验证定向重试、兼容接管和互斥。 | 未实现 | 未运行，待移植并验证本行行为 |

## P2

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P2-01 | §2.1、§2.4 主控共用规划，限制只读权限、计划规模和显式预约意图 | M4 agents/supervisor | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts)、[form-engine.test.ts](../apps/api/src/agent/form-engine.test.ts) 校验只读投影、缺少意图和条件预约。H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 复核调度 | 未实现 | 未运行，待移植并验证本行行为 |
| P2-02 | §2.1 对缺失专场绑定的计划只纠正一次，不能退回通用费率 | M4 agents/supervisor | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 缺范围时纠正，仍不明确则保留独立问题并请求澄清 | 未实现 | 未运行，待移植并验证本行行为 |
| P2-03 | §2.1 简单问题走快速路径，复杂请求不丢约束 | M4 agents/supervisor | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 三组实模对照覆盖 8/8 意图约束。最新详情 1467 ms、简单双问 287 ms，依赖对照分别为 1626、5243 ms。 | 未实现 | 未运行，待移植并验证本行行为 |
| P2-04 | §2.1 通过已核实引用处理跨轮指代，拒绝串用其他会话对象 | M4 agents/supervisor | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 只接受同会话、可见、未失效的已发布选择，指代不明或越界时拒绝补全。 | 未实现 | 未运行，待移植并验证本行行为 |

## P3

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P3-01 | §2.2 拍卖会、专场、详情顺序查询，保留有效 ID | M4 agents/auction | U [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts) 验证三次工具调用及 ID。H32 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 返回秋拍书画五场 | 部分实现 | M1 目录 1/44 与拍品归属符合，待实现顺序查询 |
| P3-02 | §2.2 歧义、无匹配、推荐和故障分流，禁止默认选第一项 | M4 agents/auction | U [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts)、[coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 分别验证同名候选、空列表和详情消失 | 未实现 | 未运行，待移植并验证本行行为 |
| P3-03 | §2.2 列表给出覆盖范围和分页，检索与推荐遵守原筛选条件 | M4 agents/auction | H35 [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts) 44 场跨 9 页，保留原筛选与覆盖信息。受控用例检查上限、日期和品类。 | 未实现 | 未运行，待移植并验证本行行为 |

## P4

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P4-01 | §2.3、§5.1 只在适用范围内检索，区分通用、未知和指定专场 | M4 agents/rules | U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts)、[coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 阻断空范围和错场金额。H32 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 使用合成专场条款 | 部分实现 | M1 通用问题已过滤范围和适用人群，待实现指定专场检索 |
| P4-02 | §2.3 同版本相邻条款补全，限次改写，不能丢角色、渠道和专场 | M4 agents/rules | U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts) 覆盖另版邻段、缺指代、约束保留及临近截止 | 未实现 | 未运行，待移植并验证本行行为 |
| P4-03 | §2.3、§3.3 缺证不承诺，冲突并列，服务异常独立上报 | M4 agents/rules | U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts) 验证冲突金额、未明示允许代领、取消和工具异常 | 未实现 | 未运行，待移植并验证本行行为 |
| P4-04 | §2.3 按已审核文档的章节和版本限长读取，复核跨段例外 | M4 agents/rules | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 限定来源版本和章节，隔两段的例外可读，预算不足、变更和过期均拒绝。 | 部分实现 | M1 规则片段与来源已核验，待实现限长章节和例外 |
| P4-05 | §2.3、§5.1 结构化匹配角色、渠道和单件拍品适用范围 | M4 agents/rules | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 检索前过滤和命中后复核角色、渠道、场次和单件。跨件例外与通用远程授权分别验。 | 未实现 | 未运行，待移植并验证本行行为 |
| P4-06 | §7.1、§8 用可核验的真实专场文件验证保证金，保留引文 | M4 agents/rules | H35 [docling-live.test.mjs](../tests/integration/docling-live.test.mjs) 官方《中国当代书画》图录第 9 页，临时索引验证历史 APP 规则、异场和现场负例。仅据该页限定回答，未上线。 | 未实现 | 未运行，待移植并验证本行行为 |

## P5

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P5-01 | §3.3、§4 独立分支先完成先展示，隐藏内部任务，定向重试原位更新 | M5 chat_worker/delivery | H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs)、[task-dispatch.spec.ts](../tests/e2e/task-dispatch.spec.ts) 验证重试、部分答复、取消与刷新顺序。U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 验证内部任务边界 | 未实现 | 未运行，待移植并验证本行行为 |
| P5-02 | §3.3 仅当用户指定且规则确实缺证时开启咨询，技术故障阻塞 | M5 chat_worker/delivery | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts)、H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证已答、缺证、后端异常及重试 | 未实现 | 未运行，待移植并验证本行行为 |
| P5-03 | §2.4 续填复用草稿，用户同意和提交独立确认，重复确认一份回执 | M5 chat_worker/delivery | U [form-repository.test.ts](../apps/api/src/repositories/form-repository.test.ts) 验证拒绝代填同意和回执重放。H32 [clarification.spec.ts](../tests/e2e/clarification.spec.ts) 验证点选隔离与草稿保留 | 未实现 | 未运行，待移植并验证本行行为 |
| P5-04 | §4 跨领域判断只推荐符合参与条件的作品，汇总失败保留独立事实 | M4 agents/synthesis | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 真实模型＋受控资料，按渠道推荐 1 件，例外 1 件待确认。无授权和综合失败时保留独立事实。 | 未实现 | 未运行，待移植并验证本行行为 |
| P5-05 | §4 推荐 A、通用规则 B、依赖 A 的专场规则 C 支持 A → A+C → A+C+B | M5 chat_worker/delivery | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 数据库回放 A → A+C → A+C+B，验证同场两件归组、引用去重、刷新和旧分支保留。 | 未实现 | 未运行，待移植并验证本行行为 |

## P6

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P6-01 | §3.4 候选绑定访客、会话、版本、选项和有效期，旧选择拒绝 | M5 agents/clarification | H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 覆盖跨访客、过期、重复选择和旧分支租约失效 | 未实现 | 未运行，待移植并验证本行行为 |
| P6-02 | §3.4、DEC-030 对应答复下点选，只恢复有关查询，插问和预约互不干扰 | M5 agents/clarification | H32 [clarification.spec.ts](../tests/e2e/clarification.spec.ts)、[task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证刷新、插问、草稿、分支重算与独立确认。模糊序号提示点选 | 未实现 | 未运行，待移植并验证本行行为 |
| P6-03 | §3.3 查询缺信息时进入 waiting_input，释放槽并暂停受影响分支 | M5 agents/clarification | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 查询和父运行进入 waiting_input，释放执行槽。候选过期跳过条件预约，选择与预约分别处理。 | 未实现 | 未运行，待移植并验证本行行为 |
| P6-04 | §7.1 进程重启后从持久化候选恢复，已成功分支不重跑 | M5 agents/clarification | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 真实 API 与 Worker 在同一子进程使用受控引擎，强制终止后恢复点选，已成功的分支不重跑。 | 未实现 | 未运行，待移植并验证本行行为 |

## P7

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P7-01 | §2.2、§5.2 拍品按明确条件过滤，列表、详情和相似查询使用有效版本 | M4 adapters/lot_search | U [lot-graph.test.ts](../apps/api/src/agent/lot-graph.test.ts)、[lot-search.test.ts](../apps/api/src/adapters/lot-search.test.ts) 校验归属与失效记录。H32 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证相似与替换，H33 核对 35 件 | 部分实现 | M1 有效版本按 ID 读取，待实现检索与相似排序 |
| P7-02 | §2.2、§5.2 同名和范围不明时不擅自选中，来源与拍品一致 | M4 adapters/lot_search | U [lot-graph.test.ts](../apps/api/src/agent/lot-graph.test.ts) 验证保留候选、拒绝错链接和已撤回记录，未定位时不做相似查询 | 部分实现 | M1 详情与来源一致，待测消歧 |
| P7-03 | §2.2、§5.2 验证《有余图》问答、相似维度、排除项及检索覆盖 | M4 adapters/lot_search | H35 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 实测《有余图》详情、数量、来源、风格相似和排除条件。U 核对分页、否定与参考作者不会扩大或缩小结果范围。 | 部分实现 | M1 2608 定位通过，待测完整问答与排除 |

## P8

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P8-01 | §3.4 拍场范围缺失时，锁内复用或追加一次私有依赖并限制总数 | M5 repositories/tasks | H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证 requestScope 原子复用、重复请求与上限 | 未实现 | 未运行，待移植并验证本行行为 |
| P8-02 | §3.4 支持通用缺字段请求，注明用途和目标，保存计划修订 | M5 repositories/tasks | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 通用缺字段请求校验用途、目标、已有前驱与修订，拒绝不允许的绑定，无法确定时回到澄清。 | 未实现 | 未运行，待移植并验证本行行为 |
| P8-03 | §3.4、§6 环、超时、双 Worker 同时接管时安全退出且原结果可读 | M5 repositories/tasks | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 动态重复、循环依赖、超时和两 Worker 并发追加使用事务及租约防护，成功分支保留。 | 未实现 | 未运行，待移植并验证本行行为 |

## P9

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P9-01 | §7.5 跨进程追踪角色、父任务、尝试、决策、结果、耗时和 Token | M6 evals/workflow | H35 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 三进程共用 traceId、独立 span，受控接收端核对重试、角色、耗时与用量，未打开日常遥测。 | 未实现 | 未运行，待移植并验证本行行为 |
| P9-02 | §7.5 报告规划与依赖、串用、澄清、引用支持、无依据回答及整轮完成率 | M6 evals/workflow | H35 [task035.json](../evals/benchmarks/task035.json) 3 题各 2 次，Supervisor 路由及依赖 6/6，绑定、澄清、引用各 2/2，串用 0/6，保证金无依据回答 0/2。 | 未实现 | 未运行，待移植并验证本行行为 |
| P9-03 | §7.5 同题对照旧流程、单 Agent 与 Supervisor 的时延、质量、成本和资源 | M6 evals/workflow | H35 [task035.json](../evals/benchmarks/task035.json) 同题三组各 6 轮，目标通过 0、1、6。报告列首答及完成分位数、重复、超时、资源与 Token，未配置单价。 | 未实现 | 未运行，待移植并验证本行行为 |
| P9-04 | §6、§7.1 验证回退时旧 Worker 不抢新版任务，保留在途结果 | M7 chat_worker/handoff | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 演练排空、独占锁和旧 Worker 领取。使用真实旧仓库模块，未切换日常镜像。见回退步骤。H36 空队列下恢复旧应用并再次切换，未演练日常在途任务。 | 未实现 | 未运行，待移植并验证本行行为 |

## R1

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R1-01 | §2.5 按宿主、角色和声明限制工具，执行前后校验输入输出 | M2 runtime/registry | U [Runtime 测试](../packages/agent-runtime/src/index.test.ts) 拒绝未知工具、越权、重复注册和不合法输出，遥测不携带输入 | 未实现 | 未运行，待移植并验证本行行为 |
| R1-02 | §5.3 应用单向依赖共享包，统一构建与依赖检查 | M2 runtime/registry | H35 [task035-validation.md](task035-validation.md) 独立目录仅拷源码和清单，冻结锁文件离线安装、递归构建、导入 API 与入库入口。另核验 Docker 成品文件和禁用依赖。 | 未实现 | 未运行，待移植并验证本行行为 |

## R2

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R2-01 | §2.5 参数明确可直调，决策循环能调用工具、完成、求助和停止 | M2 runtime/budget | U [Runtime 测试](../packages/agent-runtime/src/index.test.ts) 受控模型覆盖 call、run、轮次限制和输出校验。仅验证执行库契约，业务决策另见 I4 | 未实现 | 未运行，待移植并验证本行行为 |
| R2-02 | §2.5 逐次预留模型请求，并发不超额，取消后不发起新调用 | M2 runtime/budget | U [Runtime 测试](../packages/agent-runtime/src/index.test.ts) 验证重试计次、并发与取消。H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证跨租约写回阻断与并发预留 | 未实现 | 未运行，待移植并验证本行行为 |
| R2-03 | §6 计划、槽位、领取上限和每轮全局调用预算分别计量 | M2 runtime/budget | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 显式重试共享 8 次领取，双 Worker 竞争末次额度。U 核对 FAQ、表单、向量、重排和真实底层调用前的预算及取消。 | 未实现 | 未运行，待移植并验证本行行为 |
| R2-04 | §2.5 相同输入及证据不得反复决策，证据变化后允许合法补救 | M2 runtime/budget | H35 [index.test.ts](../packages/agent-runtime/src/index.test.ts) 相同工具、输入和证据拒绝重复，证据版本变化允许新操作。文件重启复用成功动作且不重置额度。 | 未实现 | 未运行，待移植并验证本行行为 |

## R3

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R3-01 | §2.5 两个领域子图使用隔离的工具与上下文，区分空结果、证据不足和技术异常 | M4 agents/graph | U [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts)、[policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts)、[coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 核对范围、取消和异常。H32 [checkpoint-concurrency.test.mjs](../tests/integration/checkpoint-concurrency.test.mjs) 验证并行运行的独立检查点 | 未实现 | 未运行，待移植并验证本行行为 |
| R3-02 | §7.2 两个领域任务可逐次归因，失败可原位重试 | M4 agents/graph | H35 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 受控 503 后成功，核对跨进程任务与尝试归属、两次模型、一次工具和 8 Token，隔离调度另验原位重试。 | 未实现 | 未运行，待移植并验证本行行为 |

## R4

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R4-01 | §5.3、§5.5 离线任务独立领取，不占在线执行槽，在线无写入工具 | M3 ingestion/runtime | H35 [joint-load.test.mjs](../tests/integration/joint-load.test.mjs) 实测并行 237 次查询。独立离线工具持续 15.5 秒，6 秒租约续期。调度取消和额度隔离另验。 | 未实现 | 未运行，待移植并验证本行行为 |
| R4-02 | §2.5、§5.6 离线决策有独立模型和工具预算、按步骤追踪及停止原因 | M3 ingestion/runtime | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 按项目累计模型和工具预算，真实 OCR 的选择、工具反馈和确认分别入账。低配额重试复用同一结果，新调用拒绝。 | 未实现 | 未运行，待移植并验证本行行为 |

## I1

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I1-01 | §5.1、§5.5 按业务键和版本映射原资料，同网址不同来源可区分 | M3 repositories/releases | U [source-plan.test.ts](../apps/ingestion/src/source-plan.test.ts)、[shadow-store.test.ts](../apps/ingestion/src/shadow-store.test.ts) 核对摘要、有效期、不可变记录与回滚。H32 导入 21 个来源 86 片段，19 个生效、2 个过期 | 部分实现 | M1 原有来源与版本逐项对齐，待测增量映射 |
| I1-02 | §5.5 只读生效版本，撤回或失效后禁止新引用 | M3 repositories/releases | H32 [release-live.test.mjs](../tests/integration/release-live.test.mjs)、[task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 覆盖候选隔离、替换、撤回后预览。U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts) 阻止失效证据 | 部分实现 | M1 时效、审核和撤回过滤通过，待测在线交付 |
| I1-03 | §5.5 数据库不可用时禁止回退到旧清单，迁移前后逐项对齐 | M3 repositories/releases | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 正式读库时断开 PG 连接无文件降级，FAQ 生成后撤回不交付。隔离导入 21 份、19 份当期有效，重复导入为零。H36 迁移前后发布指针未变，读库核验 19 份生效资料。 | 部分实现 | M1 无文件回退，白名单一致，待测在线故障 |

## I2

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I2-01 | §5.3 作业创建、进度、问题、取消与失败项重试，重复请求幂等 | M3 ingestion/queue | H32 [ingestion-queue.test.mjs](../tests/integration/ingestion-queue.test.mjs) 验证重复提交、取消和失败项恢复。U [queue.test.ts](../apps/ingestion/src/queue.test.ts) 报告异常位置且不存原文 | 未实现 | 未运行，待移植并验证本行行为 |
| I2-02 | §5.5 续租、过期拒写，接管时只复用通过摘要检查的步骤 | M3 ingestion/queue | U [queue.test.ts](../apps/ingestion/src/queue.test.ts) 拒绝损坏产物和失去心跳后的调用。H32 [ingestion-queue.test.mjs](../tests/integration/ingestion-queue.test.mjs) 验证队列接管 | 未实现 | 未运行，待移植并验证本行行为 |
| I2-03 | §5.3 独立 LangGraph 入库图持久化策略、反馈和恢复点 | M3 ingestion/queue | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 文档和拍品分别进入独立图。按步骤及动作摘要恢复，实际验证 OCR 不重复、索引丢回执和拍品断点续传。H36 在日常库核对 0014 结构，未投递新作业。 | 未实现 | 未运行，待移植并验证本行行为 |
| I2-04 | §5.3 独立入库进程、健康检查、专用配置及受限文件卷 | M3 ingestion/queue | H35 [ingestion-queue.test.mjs](../tests/integration/ingestion-queue.test.mjs) 独立宿主机文件进程实测暂停、心跳、强制终止、重启与过期租约接管。仅通过标准输入将当次字节传入只读禁网容器。 | 未实现 | 未运行，待移植并验证本行行为 |
| I2-05 | §5.5 统一记录项、步骤、外部引用、复核和作业汇总，区分部分成功 | M3 ingestion/queue | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 批次中失败、暂存、需复核三项各一。文件和拍品按作业查步骤、动作、引用、修订及计数。 | 未实现 | 未运行，待移植并验证本行行为 |

## I3

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I3-01 | §5.3–5.4、DEC-029 Docling 解析文字 PDF、DOCX，位置可回查 | M3 ingestion/documents | U [ragflow-stage.test.ts](../apps/ingestion/src/ragflow-stage.test.ts) 覆盖页、段和表格。H31、H32 [docling-live.test.mjs](../tests/integration/docling-live.test.mjs)、[release-live.test.mjs](../tests/integration/release-live.test.mjs) 验证真实解析与外部切片读回。范围限文字层和 DOCX | 未实现 | 未运行，待移植并验证本行行为 |
| I3-02 | §5.4 序号、位置、内容摘要一致，破损或空白页阻止正常暂存 | M3 ingestion/documents | U [queue.test.ts](../apps/ingestion/src/queue.test.ts)、[ragflow-stage.test.ts](../apps/ingestion/src/ragflow-stage.test.ts) 拒绝漏段、重复引用和坏页，H32 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 核对读回位置 | 未实现 | 未运行，待移植并验证本行行为 |
| I3-03 | §5.1、§5.4 规则与公告按章节、条款和表头切片，保留父子关系 | M3 ingestion/documents | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 验证按章、条款和跨页表头拆分及继承，Word 按标题节点保留层级，真实 Docling 段落和表格共用同一章。 | 未实现 | 未运行，待移植并验证本行行为 |
| I3-04 | §5.6 细化语义切片，识别“前款”和例外，决定补上下文或合并 | M3 ingestion/documents | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 前款、例外需要同章且范围兼容。合并只拼接原文并保存两端位置。真实模型对漏召回做局部合并，见 I8。 | 未实现 | 未运行，待移植并验证本行行为 |

## I4

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I4-01 | §5.4 检查输入类型、大小、页数和解压上限，隔离指定范围冲突 | M3 ingestion/agent | H35 [docling-live.test.mjs](../tests/integration/docling-live.test.mjs) 禁网容器拒绝文件超限、101 页、错误格式、压缩包条目或解压大小超限。U 核对注入及 OCR 前后专场冲突。 | 未实现 | 未运行，待移植并验证本行行为 |
| I4-02 | §5.4 可信模板固定执行，同一批次不逐行重复规划 | M3 ingestion/agent | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 模板须由可信清单显式指定，版本和内容绑定。可信规则不做分类，未标注、混合或异常按证据分支。 | 未实现 | 未运行，待移植并验证本行行为 |
| I4-03 | §2.5、§5.4 模型对未知或混合样本分类，选择受限工具或求助 | M3 ingestion/agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 真实模型对未知规则 PDF 选 use_clauses，对混排 Word 选 use_tables。主机拒绝工具状态无效、范围冲突及越权。 | 未实现 | 未运行，待移植并验证本行行为 |
| I4-04 | §5.4 只对异常页 OCR 或重提取表格，正常空白页不误修 | M3 ingestion/agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 30 页真实解析与 OCR 仅读第 8、9、10、17 页，其他 26 页摘要不变。表头恢复和缺失拒绝为受控反例。 | 未实现 | 未运行，待移植并验证本行行为 |
| I4-05 | §5.4、§5.6 根据反馈改变下一步，连续无改善或预算耗尽停止 | M3 ingestion/agent | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 同一异常返回改善、无改善、帮助及预算不足时分别验证下一步。真实试验检索仍失败即送审。 | 未实现 | 未运行，待移植并验证本行行为 |
| I4-06 | §5.5 复核报告列位置、原因和备选动作，修订后重新核验 | M3 ingestion/agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 位置、原因、可选操作和上个版本可查。修订键隔离，错误来源被拒，同源修订重新暂存并需另行审核。 | 未实现 | 未运行，待移植并验证本行行为 |

## I5

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I5-01 | §5.2 结构化 CSV、JSON 校验拍品身份、同场编号和来源，错误定位到行 | M3 ingestion/lots | U [lot-input.test.ts](../apps/ingestion/src/lot-input.test.ts)、[lots.test.ts](../apps/ingestion/src/lots.test.ts) 检查多行引号、冲突 ID、错链和行级失败。F [lots.test.mjs](../tests/fixtures/guardian-autumn-2026/lots.test.mjs) 核对公开样本 | 未实现 | 未运行，待移植并验证本行行为 |
| I5-02 | §5.2、DEC-029 复用 RAGFlow 的 ES，独立拍品索引与只读别名 | M3 ingestion/lots | H32 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证隔离索引。H33 新增 30 件，35/35 定位及详情，核对每件 1024 维向量及新增正文摘要 | 部分实现 | M1 别名只读通过，待测隔离索引写入 |
| I5-03 | §5.2 重复导入不重复向量化，元数据修正可复用向量 | M3 ingestion/lots | U [lots.test.ts](../apps/ingestion/src/lots.test.ts) 统计向量请求和单件元数据变化，H32 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证重复导入 | 未实现 | 未运行，待移植并验证本行行为 |
| I5-04 | §5.2、§5.5 批处理按原文、策略、模型版本断点续传，只更新受影响项 | M3 ingestion/lots | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 验证独立行恢复、抽取和嵌入版本缓存、断开回执、取消与修订。重复导入保留其余四件。 | 未实现 | 未运行，待移植并验证本行行为 |
| I5-05 | §5.1–5.2、§5.6 提取范围与作品字段，逐字段保存原文位置、引句和来源 | M3 ingestion/lots | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 实模核对《有余图》5 项。长图录分段、上款与作者分离、年龄不推年代另测。明示范围按原文提取位置和引句，不将清单标注算入抽取率。 | 部分实现 | M1 引文偏移和摘要通过，待测抽取 |
| I5-06 | §5.2、§5.6 模型推断和事实分开，推断只辅助召回或加权 | M3 ingestion/lots | H35 [lot-features.test.ts](../apps/ingestion/src/lot-features.test.ts) 事实逐字核对，推断只能参与辅助排序。无依据标签和同名人物不能进入答复。实模标签在 0～1 个之间波动。 | 未实现 | 未运行，待移植并验证本行行为 |

## I6

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I6-01 | §5.4–5.5 候选外部写入后定向读回，切换前旧版仍可查 | M3 ingestion/releases | H32 [release-live.test.mjs](../tests/integration/release-live.test.mjs)、[lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证候选、发布、替换、旧版失效与撤回。H33 核对旧 5 件版本不变。H36 两个 Worker 各按原版本读回 35 件，未重建索引。 | 未实现 | 未运行，待移植并验证本行行为 |
| I6-02 | §5.5 审核绑定完整语义摘要，按生效期、预期旧版本和序号切换 | M3 ingestion/releases | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 分别变更角色、渠道、场次、单件，旧审核不能转移。验证延迟越过有效期、迟到发布、摘要篡改与并发切换。 | 部分实现 | M1 审批摘要通过，待测原子切换 |
| I6-03 | §5.4、§7.3 候选的索引和抽样检索均合格，失败时不影响原有效版 | M3 ingestion/releases | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 核对全文片段及首中尾与例外抽检，读回失败、探测超时不推进生效指针，旧版仍可用。 | 未实现 | 未运行，待移植并验证本行行为 |
| I6-04 | §5.5 新交付逐次校验版本，旧内容不能被 FAQ、预览、重试或历史引用重新带回 | M5 chat_worker/delivery | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 正式读库故障与撤回阻断新交付，含生成中 FAQ、预览、取消、重试、过期选择和跨轮指代。既有历史消息单独保留。 | 未实现 | 未运行，待移植并验证本行行为 |
| I6-05 | §5.5 外部超时先对账，撤回后异步清理，晚到写入不能复活 | M3 ingestion/releases | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 模拟回执丢失、真实 PUT 后取消，清理复跑、共享引用保护和延迟写入对账。RAGFlow 空集丢回执另验。 | 未实现 | 未运行，待移植并验证本行行为 |

## I7

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I7-01 | §5.5、§7.3 同时运行批量写入和在线查询，记录检索时延 | M6 evals/ingestion | H32 [joint-load.test.mjs](../tests/integration/joint-load.test.mjs) 单客户端、两条合成题。基线 30 次 P95 为 67.6 ms，并行时 138 次 P95 为 67.9 ms。仅验证这组检索对照 | 未实现 | 未运行，待移植并验证本行行为 |
| I7-02 | §5.5、§7.3 分开限流，持续负载下可暂停和恢复，给出可复现容量结论 | M6 evals/ingestion | H35 [task035-validation.md](task035-validation.md) 36 轮对话与 3 批真实发布，首答与整轮 P95 为 2034 / 2485 ms，ES 50 个观测点。5 项暂停后原批恢复。结论限本机配置。 | 未实现 | 未运行，待移植并验证本行行为 |
| I7-03 | §7.3、§7.5 统计每分钟处理量、每件成本、抽取质量、复核率、失败重试率和补救改善率 | M6 evals/ingestion | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 文件与拍品分别报告分母、吞吐、Token、故障、重试、复核和改善。抽取正确性按独立标注样本核对。无单价或无分母返回 null。 | 未实现 | 未运行，待移植并验证本行行为 |
| I7-04 | §7.5 用标注拍品 ID 报告 Recall@K、NDCG@K 和特征质量 | M6 evals/ingestion | H35 [lot-retrieval-gold.json](../tests/fixtures/guardian-autumn-2026/lot-retrieval-gold.json) 35 件、16 组人工标注、115 个向量。四组 Recall@5、NDCG@5 与特征结果见本轮记录。未据此启用背景向量。 | 未实现 | 未运行，待移植并验证本行行为 |

## I8

| ID | 来源与预期 | 目标阶段与入口 | 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I8-01 | 增补 §5.6 从候选生成带证据的改写、例外、跨段、否定和无答案题 | M3 ingestion/feedback | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 真实生成改写、例外、跨段、否定及无答案。记录题源、版本、题答摘要与证据位置。无答案题逐窗盲查，存疑转复核。 | 未实现 | 未运行，待移植并验证本行行为 |
| I8-02 | 增补 §5.6 固定人工基准与自动题分开真实检索，同题前后对照 | M3 ingestion/feedback | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 人工和生成分组计量。真实索引复测保持题集摘要，人工题命中 0→1，自动可回答题命中 2→3。最终复测误引与无依据各 2→1，未发布。 | 未实现 | 未运行，待移植并验证本行行为 |
| I8-03 | 增补 §5.6 定位漏召回原因，只修受影响单元，复测并保护固定集 | M3 ingestion/feedback | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 真实缺例外触发相邻合并及同题复测，仍有缺口而转复核。U 验证成功改善、基线回退、仅答错不改索引和无关段不变。 | 未实现 | 未运行，待移植并验证本行行为 |

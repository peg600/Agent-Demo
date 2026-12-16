# Python 迁移矩阵 · TASK-041 r1

沿用[原 82 项](requirements-matrix.md)、[决策](decisions.md#dec-035-python-后续阶段)、[计划](../PYTHON_MIGRATION_PLAN.md)和原矩阵七种状态。M1 交接基线为 bc66f39。每行展示原目标及 Node 样本，保留 M1、TASK-039 基线与 [TASK-040](history/TASK-040/r1-01-result.md) 的日常证据。TASK-041 的新增证据仅限实验分支。下面的“已验证”只覆盖列明的验收边界，不能据此推算项目完成度或推断已上线。

**运行方法**　[后端手册](../backend/README.md)列出依赖和额外实验。模块相对 [backend/src/gard](../backend/src/gard)，测试名对应 [backend/tests](../backend/tests) 的 test_名称.py。从工作树根运行 `./backend/verify.ps1 -NodeReplay -Docling -Live`，按文件自动分库并拒绝漏组或跳过。各行另注实测入口见 [acceptance](../backend/acceptance)。[本轮结果](result.md)、[分组与反例](task039-validation.md)、[首轮计量](task039-metrics.json)和[追加计量](task039-recheck.json)记录命令、异常与复测。原样本列中 U、H、F 等均为历史证据。

**验收边界**　P1-03、P1-04、P9-04 按 DEC-034 从空运行表开始，使用隔离模拟旧协议、重启、原位重试与旧镜像回退验证，不迁移真实旧记录。P9-03 历史三种策略以 Node 版本复现，追加 Python 对照。I7 的容量限于本机指定负载。I8 以正确识别退化并阻止发布为通过条件，实际题集并未全部答对。

**行状态**　P 36 项、R 10 项、I 36 项。已验证 80 项，P2-02、P2-03 部分实现。已实现待验证、未实现、受阻、已延期、已取消各 0 项。TASK-039 曾在单轮验收中全部通过。TASK-040 同题五次出现三次超时，重新打开该项。计量与原因见[复盘](task040-latency.md)。041 复核发现 P2-02 在原版有省略拍场字样的反例，重新打开。

## P1

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P1-01 | §3.1–3.2 两种模式编译同一版本的任务，直接前置项只投影获准的专场字段 | `schemas/plan`、`schemas/results` · contracts、coordination | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 验证两种模式、五场去重与空范围。H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 检查私有投影不外泄 | 已验证 | 两种模式、直接依赖、五项上限和公开投影拒越权 |
| P1-02 | §3.1、§6 越权绑定、无效 ID、未知字段和依赖环在执行前被拒绝 | `schemas/plan` · contracts | H35 [dispatch-protocol.test.ts](../apps/api/src/agent/dispatch-protocol.test.ts) 两种模式均在工具执行前拒绝未知字段、无效目标、越权绑定和环，旧协议仅接受兼容形状。 | 已验证 | 两种模式拒环、无效标识、越权绑定、混合版本和额外字段 |
| P1-03 | §6 旧计划和结果可读，无版本记录不虚构拍场 | `schemas/plan`、`schemas/results` · contracts、compatibility | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 读取旧记录。H32 迁移保留合成旧运行。H36 原 15 条运行及检查点数据摘要不变。 | 已验证 | 旧输入兼容读取，无版本不授予范围。DEC-034 不导入旧运行 |
| P1-04 | §6 升级前失败的旧运行可定向重试 | `repositories/dispatch` · dispatch、contracts | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 隔离库以 c4c3ac8 调度模块写入旧运行，验证定向重试、兼容接管和互斥。 | 已验证 | 同库合成无版本计划和结果，重试 A 时 B 未被重领且内容未变。DEC-034 仅保留兼容读写和新任务重试，不将 Node 在途记录交给 Python |

## P2

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P2-01 | §2.1、§2.4 主控共用规划，限制只读权限、计划规模和显式预约意图 | `agents/supervisor`、`agents/forms` · supervisor、contracts、forms | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts)、[form-engine.test.ts](../apps/api/src/agent/form-engine.test.ts) 校验只读投影、缺少意图和条件预约。H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 复核调度 | 已验证 | 模式、预约意图、规模与条件草稿校验 |
| P2-02 | §2.1 对缺失专场绑定的计划只纠正一次，不能退回通用费率 | `agents/supervisor` · supervisor、coordination | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 缺范围时纠正，仍不明确则保留独立问题并请求澄清 | 部分实现 | 显式拍场已校验。041 发现原版有数量条件且“对应保证金”省略“场”时可能接受无绑定提案。实验 B 已补充纠偏与澄清的模拟测试，日常原版仍有缺口 |
| P2-03 | §2.1 简单问题走快速路径，复杂请求不丢约束 | `agents/supervisor` · supervisor、coordination | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 三组实模对照覆盖 8/8 意图约束。最新详情 1467 ms、简单双问 287 ms，依赖对照分别为 1626、5243 ms。 | 部分实现 | TASK-039 原四题 9 条约束通过，组合推荐 12857 ms。TASK-040 同一推荐题五次仅两次完成。三次主控规划超时，0 个工具启动。详见[时间线](task040-latency.md)。041 [双组实验](task041-supervisor-ab.md)复验原题、变体与反例。仅覆盖有限问法，含澄清与跨主题干扰风险，日常未切换 |
| P2-04 | §2.1 通过已核实引用处理跨轮指代，拒绝串用其他会话对象 | `agents/continuation` · coordination | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 只接受同会话、可见、未失效的已发布选择，指代不明或越界时拒绝补全。 | 已验证 | 同会话已核实引用，异会话、失效版本、歧义均拒绝。实测署款追问 |

## P3

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P3-01 | §2.2 拍卖会、专场、详情顺序查询，保留有效 ID | `agents/catalogue` · catalogue、api | U [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts) 验证三次工具调用及 ID。H32 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 返回秋拍书画五场 | 已验证 | 顺序和标识校验，真实秋拍书画返回五场 |
| P3-02 | §2.2 歧义、无匹配、推荐和故障分流，禁止默认选第一项 | `agents/catalogue` · catalogue、dispatch、supervisor | U [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts)、[coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 分别验证同名候选、空列表和详情消失 | 已验证 | 歧义、空、失效、推荐及异常分流。大观题一次泛问，修复后限定拍卖会并保留候选，见[同条件补测](task039-comparison.json) |
| P3-03 | §2.2 列表给出覆盖范围和分页，检索与推荐遵守原筛选条件 | `agents/catalogue`、`api/catalogue` · catalogue、api | H35 [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts) 44 场跨 9 页，保留原筛选与覆盖信息。受控用例检查上限、日期和品类。 | 已验证 | 44 场按每页 5 场读取九页，无重漏且集合与整场详情一致，另测推荐覆盖和筛选 |

## P4

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P4-01 | §2.3、§5.1 只在适用范围内检索，区分通用、未知和指定专场 | `agents/policy` · policy、coordination | U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts)、[coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 阻断空范围和错场金额。H32 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 使用合成专场条款 | 已验证 | 前后范围校验，通用、未明、指定与异场，另见 M5 官网 |
| P4-02 | §2.3 同版本相邻条款补全，限次改写，不能丢角色、渠道和专场 | `agents/policy` · policy | U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts) 覆盖另版邻段、缺指代、约束保留及临近截止 | 已验证 | 同版相邻条款、约束、临近截止与限次改写 |
| P4-03 | §2.3、§3.3 缺证不承诺，冲突并列，服务异常独立上报 | `agents/policy` · policy、dispatch | U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts) 验证冲突金额、未明示允许代领、取消和工具异常 | 已验证 | 冲突保留，证据不足拒答，技术错误未开启咨询 |
| P4-04 | §2.3 按已审核文档的章节和版本限长读取，复核跨段例外 | `agents/policy` · policy | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 限定来源版本和章节，隔两段的例外可读，预算不足、变更和过期均拒绝。 | 已验证 | 同章例外、替换、超长和过期拒读 |
| P4-05 | §2.3、§5.1 结构化匹配角色、渠道和单件拍品适用范围 | `agents/policy` · policy、coordination | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 检索前过滤和命中后复核角色、渠道、场次和单件。跨件例外与通用远程授权分别验。 | 已验证 | 角色渠道前后核验，单件否决未扩为整场 |
| P4-06 | §7.1、§8 用可核验的真实专场文件验证保证金，保留引文 | `agents/policy`、`ingestion/release` · policy | H35 [docling-live.test.mjs](../tests/integration/docling-live.test.mjs) 官方《中国当代书画》图录第 9 页，临时索引验证历史 APP 规则、异场和现场负例。仅据该页限定回答，未上线。 | 已验证 | 实测官方图录第九页、版本链接与异场现场负例，撤回不承诺。M5 历史样本 |

## P5

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P5-01 | §3.3、§4 独立分支先完成先展示，隐藏内部任务，定向重试原位更新 | `repositories/dispatch`、`api/events` · dispatch、api | H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs)、[task-dispatch.spec.ts](../tests/e2e/task-dispatch.spec.ts) 验证重试、部分答复、取消与刷新顺序。U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 验证内部任务边界 | 已验证 | PG 顺序、预览、定向重试和 13/14 事件回放，隐去内部项 |
| P5-02 | §3.3 仅当用户指定且规则确实缺证时开启咨询，技术故障阻塞 | `repositories/dispatch` · dispatch、contracts | U [coordination.test.ts](../apps/api/src/agent/coordination.test.ts)、H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证已答、缺证、后端异常及重试 | 已验证 | 显式条件和缺证才可开通，故障和过期选项不触发 |
| P5-03 | §2.4 续填复用草稿，用户同意和提交独立确认，重复确认一份回执 | `repositories/forms`、`agents/forms` · forms、api | U [form-repository.test.ts](../apps/api/src/repositories/form-repository.test.ts) 验证拒绝代填同意和回执重放。H32 [clarification.spec.ts](../tests/e2e/clarification.spec.ts) 验证点选隔离与草稿保留 | 已验证 | 两次确认同回执，强制重启、刷新及同意校验，见 recovery.mjs |
| P5-04 | §4 跨领域判断只推荐符合参与条件的作品，汇总失败保留独立事实 | `agents/synthesis` · coordination、dispatch | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 真实模型＋受控资料，按渠道推荐 1 件，例外 1 件待确认。无授权和综合失败时保留独立事实。 | 已验证 | 两件候选、单件例外及证据复核，model.mjs 实模选一保留一 |
| P5-05 | §4 推荐 A、通用规则 B、依赖 A 的专场规则 C 支持 A → A+C → A+C+B | `repositories/dispatch` · dispatch、api | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 数据库回放 A → A+C → A+C+B，验证同场两件归组、引用去重、刷新和旧分支保留。 | 已验证 | 真实 PG 三分支首发顺序、依赖与全局来源重排，受控下游 |

## P6

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P6-01 | §3.4 候选绑定访客、会话、版本、选项和有效期，旧选择拒绝 | `repositories/choices`、`api/runs` · api、dispatch | H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 覆盖跨访客、过期、重复选择和旧分支租约失效 | 已验证 | 过期、归属、重复选择、旧版本拒绝，旧操作实测 409 |
| P6-02 | §3.4、DEC-030 对应答复下点选，只恢复有关查询，插问和预约互不干扰 | `agents/forms`、`repositories/choices` · forms、api、dispatch | H32 [clarification.spec.ts](../tests/e2e/clarification.spec.ts)、[task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证刷新、插问、草稿、分支重算与独立确认。模糊序号提示点选 | 已验证 | 澄清和草稿独立，插问不抢确认。Vue 重启点选和刷新保留 |
| P6-03 | §3.3 查询缺信息时进入 waiting_input，释放槽并暂停受影响分支 | `repositories/dispatch` · dispatch、api | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 查询和父运行进入 waiting_input，释放执行槽。候选过期跳过条件预约，选择与预约分别处理。 | 已验证 | 等待时释放槽，过期跳过条件草稿，成功分支保留 |
| P6-04 | §7.1 进程重启后从持久化候选恢复，已成功分支不重跑 | `repositories/choices` · api_restart、dispatch | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 真实 API 与 Worker 在同一子进程使用受控引擎，强制终止后恢复点选，已成功的分支不重跑。 | 已验证 | 独立进程中断恢复和真实三服务重启，未重复执行已成功项 |

## P7

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P7-01 | §2.2、§5.2 拍品按明确条件过滤，列表、详情和相似查询使用有效版本 | `agents/lot_search`、`agents/catalogue` · catalogue、evaluate | U [lot-graph.test.ts](../apps/api/src/agent/lot-graph.test.ts)、[lot-search.test.ts](../apps/api/src/adapters/lot-search.test.ts) 校验归属与失效记录。H32 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证相似与替换，H33 核对 35 件 | 已验证 | 35 件版本及现行指针，固定窗口不扩大筛选，真实相似检索 |
| P7-02 | §2.2、§5.2 同名和范围不明时不擅自选中，来源与拍品一致 | `agents/catalogue` · catalogue、coordination | U [lot-graph.test.ts](../apps/api/src/agent/lot-graph.test.ts) 验证保留候选、拒绝错链接和已撤回记录，未定位时不做相似查询 | 已验证 | 同名不默认选中、跨场禁止调用、错版本拒绝 |
| P7-03 | §2.2、§5.2 验证《有余图》问答、相似维度、排除项及检索覆盖 | `agents/lot_search`、`evaluate` · catalogue、evaluate | H35 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 实测《有余图》详情、数量、来源、风格相似和排除条件。U 核对分页、否定与参考作者不会扩大或缩小结果范围。 | 已验证 | 实测鱼数、署款、来源与排除自身，相似首件 2632。金标第 1 题仅部分召回，详见 I7-04 |

## P8

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P8-01 | §3.4 拍场范围缺失时，锁内复用或追加一次私有依赖并限制总数 | `repositories/dispatch` · dispatch | H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证 requestScope 原子复用、重复请求与上限 | 已验证 | 真实锁内追加和复用，竞争及总数上限 |
| P8-02 | §3.4 支持通用缺字段请求，注明用途和目标，保存计划修订 | `schemas/plan`、`repositories/dispatch` · coordination、dispatch | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 通用缺字段请求校验用途、目标、已有前驱与修订，拒绝不允许的绑定，无法确定时回到澄清。 | 已验证 | 请求目的、目标、已有前驱和修订上限，拒绝未授权绑定 |
| P8-03 | §3.4、§6 环、超时、双 Worker 同时接管时安全退出且原结果可读 | `repositories/dispatch` · dispatch、contracts | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 动态重复、循环依赖、超时和两 Worker 并发追加使用事务及租约防护，成功分支保留。 | 已验证 | 拒环和逾时，双连接竞争、失效令牌与成功结果保留 |

## P9

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| P9-01 | §7.5 跨进程追踪角色、父任务、尝试、决策、结果、耗时和 Token | `observe`、`chat_worker`、`api/conversations` · observe、runtime | H35 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 三进程共用 traceId、独立 span，受控接收端核对重试、角色、耗时与用量，未打开日常遥测。 | 已验证 | TASK-040 检出旧格式被本机拒收，改用 OTLP。三进程受控测试和 trace-daily.ps1 实机复验，合成提货请求收录六条父子记录。未检查每种模型用量的计费 |
| P9-02 | §7.5 报告规划与依赖、串用、澄清、引用支持、无依据回答及整轮完成率 | `agents/supervisor`、`agents/policy` · coordination、policy | H35 [task035.json](../evals/benchmarks/task035.json) 3 题各 2 次，Supervisor 路由及依赖 6/6，绑定、澄清、引用各 2/2，串用 0/6，保证金无依据回答 0/2。 | 已验证 | 保留 039 同资源上限九次对照。040 的组合推荐单独记录三条约束与超时，见[补测](task040-timings.json)，不将“模型已返回”计作约束齐全。041 [评分](../backend/acceptance/supervisor_ab.py)核对作用域、原文、整条回复和 SSE 终态 |
| P9-03 | §7.5 同题对照旧流程、单 Agent 与 Supervisor 的时延、质量、成本和资源 | `agents/supervisor` · supervisor | H35 [task035.json](../evals/benchmarks/task035.json) 同题三组各 6 轮，目标通过 0、1、6。报告列首答及完成分位数、重复、超时、资源与 Token，未配置单价。 | 已验证 | 039 历史三组与双版本同条件样本保留。040 补充主控 high 与 none 各三次的耗时、用量和三条约束，均仅一次完整满足。041 [配对记录](task041-pairs.jsonl)保留失败、Token 缺值与双过子集。无价格数据 |
| P9-04 | §6、§7.1 验证回退时旧 Worker 不抢新版任务，保留在途结果 | `repositories/dispatch`、`db/online` · dispatch、targets | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 演练排空、独占锁和旧 Worker 领取。使用真实旧仓库模块，未切换日常镜像。见回退步骤。H36 空队列下恢复旧应用并再次切换，未演练日常在途任务。 | 已验证 | 039 两轮隔离回退，040 旧库无活跃任务后停 API 和两名 Worker，日常独立库确认两个持锁进程，旧容器停止。未故障注入实际日常回退 |

## R1

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R1-01 | §2.5 按宿主、角色和声明限制工具，执行前后校验输入输出 | `runtime`、`schemas` · runtime、contracts | U [Runtime 测试](../packages/agent-runtime/src/index.test.ts) 拒绝未知工具、越权、重复注册和不合法输出，遥测不携带输入 | 已验证 | 双向校验、重复注册和越权工具拒绝，遥测剔除原文 |
| R1-02 | §5.3 应用单向依赖共享包，统一构建与依赖检查 | `launch`、`runtime` · boundaries | H35 [task035-validation.md](task035-validation.md) 独立目录仅拷源码和清单，冻结锁文件离线安装、递归构建、导入 API 与入库入口。另核验 Docker 成品文件和禁用依赖。 | 已验证 | AST 单向依赖、冷导入、冻结锁、无网络镜像和独立 Web 构建通过 |

## R2

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R2-01 | §2.5 参数明确可直调，决策循环能调用工具、完成、求助和停止 | `runtime` · runtime、ingestion_agent | U [Runtime 测试](../packages/agent-runtime/src/index.test.ts) 受控模型覆盖 call、run、轮次限制和输出校验。仅验证执行库契约，业务决策另见 I4 | 已验证 | 直调与决策循环受控反例，真实选择、确认、求助见 I4 |
| R2-02 | §2.5 逐次预留模型请求，并发不超额，取消后不发起新调用 | `runtime`、`repositories/dispatch` · runtime、dispatch | U [Runtime 测试](../packages/agent-runtime/src/index.test.ts) 验证重试计次、并发与取消。H32 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 验证跨租约写回阻断与并发预留 | 已验证 | 并发末次预留、503 逐次计费、取消与过期拒写 |
| R2-03 | §6 计划、槽位、领取上限和每轮全局调用预算分别计量 | `repositories/dispatch`、`runtime` · dispatch、catalogue、api | H35 [task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 显式重试共享 8 次领取，双 Worker 竞争末次额度。U 核对 FAQ、表单、向量、重排和真实底层调用前的预算及取消。 | 已验证 | 五项、双槽、八次领取和底层调用限制，路由消耗计入 15 秒 |
| R2-04 | §2.5 相同输入及证据不得反复决策，证据变化后允许合法补救 | `runtime`、`ingestion/store` · runtime、ingestion_store | H35 [index.test.ts](../packages/agent-runtime/src/index.test.ts) 相同工具、输入和证据拒绝重复，证据版本变化允许新操作。文件重启复用成功动作且不重置额度。 | 已验证 | 同证据防重复，新证据允许补救，接管不重置预算 |

## R3

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R3-01 | §2.5 两个领域子图使用隔离的工具与上下文，区分空结果、证据不足和技术异常 | `agents/catalogue`、`agents/policy` · catalogue、policy、coordination | U [auction-graph.test.ts](../apps/api/src/agent/auction-graph.test.ts)、[policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts)、[coordination.test.ts](../apps/api/src/agent/coordination.test.ts) 核对范围、取消和异常。H32 [checkpoint-concurrency.test.mjs](../tests/integration/checkpoint-concurrency.test.mjs) 验证并行运行的独立检查点 | 已验证 | 角色工具隔离，零结果、缺证和异常分流，双 Worker 实测 |
| R3-02 | §7.2 两个领域任务可逐次归因，失败可原位重试 | `observe`、`repositories/dispatch` · observe、runtime、dispatch、dispatch_heartbeat | H35 [agent-live.test.mjs](../tests/integration/agent-live.test.mjs) 受控 503 后成功，核对跨进程任务与尝试归属、两次模型、一次工具和 8 Token，隔离调度另验原位重试。 | 已验证 | 受控 503 后成功并调用工具，同一任务三条记录、两次模型预留、10 Token。真实三进程相关性、原位重试另测 |

## R4

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| R4-01 | §5.3、§5.5 离线任务独立领取，不占在线执行槽，在线无写入工具 | `ingestion/worker`、`chat_worker` · boundaries、ingestion_store | H35 [joint-load.test.mjs](../tests/integration/joint-load.test.mjs) 实测并行 237 次查询。独立离线工具持续 15.5 秒，6 秒租约续期。调度取消和额度隔离另验。 | 已验证 | 联合负载 6 件并行 6 问，离线续租与过期接管，在线无入库工具 |
| R4-02 | §2.5、§5.6 离线决策有独立模型和工具预算、按步骤追踪及停止原因 | `ingestion/store`、`ingestion/agent` · ingestion_store、ingestion_agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 按项目累计模型和工具预算，真实 OCR 的选择、工具反馈和确认分别入账。低配额重试复用同一结果，新调用拒绝。 | 已验证 | 独立计数、步骤与停止原因，实模确认额度不足被拦 |

## I1

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I1-01 | §5.1、§5.5 按业务键和版本映射原资料，同网址不同来源可区分 | `db/snapshot`、`digests` · compatibility、database | U [source-plan.test.ts](../apps/ingestion/src/source-plan.test.ts)、[shadow-store.test.ts](../apps/ingestion/src/shadow-store.test.ts) 核对摘要、有效期、不可变记录与回滚。H32 导入 21 个来源 86 片段，19 个生效、2 个过期 | 已验证 | 白名单四表逐项核对，版本按业务键区分，19 份生效文档 |
| I1-02 | §5.5 只读生效版本，撤回或失效后禁止新引用 | `agents/policy`、`repositories/dispatch` · database、dispatch | H32 [release-live.test.mjs](../tests/integration/release-live.test.mjs)、[task-dispatch.test.mjs](../tests/integration/task-dispatch.test.mjs) 覆盖候选隔离、替换、撤回后预览。U [policy-graph.test.ts](../apps/api/src/agent/policy-graph.test.ts) 阻止失效证据 | 已验证 | 未批准、过期、撤回、错误指针拒绝，M5 实际撤回 |
| I1-03 | §5.5 数据库不可用时禁止回退到旧清单，迁移前后逐项对齐 | `db/snapshot`、`agents/faq` · database、policy、dispatch、api | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 正式读库时断开 PG 连接无文件降级，FAQ 生成后撤回不交付。隔离导入 21 份、19 份当期有效，重复导入为零。H36 迁移前后发布指针未变，读库核验 19 份生效资料。 | 已验证 | 039 关闭真实连接池后拒绝旧清单。040 停写后比对四表逐行摘要、有效期和指针，35 件、19 份、84 片段一致。原索引保持可读 |

## I2

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I2-01 | §5.3 作业创建、进度、问题、取消与失败项重试，重复请求幂等 | `ingestion/cli`、`ingestion/store` · ingestion_store | H32 [ingestion-queue.test.mjs](../tests/integration/ingestion-queue.test.mjs) 验证重复提交、取消和失败项恢复。U [queue.test.ts](../apps/ingestion/src/queue.test.ts) 报告异常位置且不存原文 | 已验证 | 重复作业、进度、取消、只重试失败项，真实修订见 M3 |
| I2-02 | §5.5 续租、过期拒写，接管时只复用通过摘要检查的步骤 | `ingestion/store`、`ingestion/worker` · ingestion_store、ingestion_recovery | U [queue.test.ts](../apps/ingestion/src/queue.test.ts) 拒绝损坏产物和失去心跳后的调用。H32 [ingestion-queue.test.mjs](../tests/integration/ingestion-queue.test.mjs) 验证队列接管 | 已验证 | 续租四次后真实中断接管，损坏结果与旧租约拒绝 |
| I2-03 | §5.3 独立 LangGraph 入库图持久化策略、反馈和恢复点 | `ingestion/worker`、`ingestion/feedback` · ingestion_recovery、ingestion_agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 文档和拍品分别进入独立图。按步骤及动作摘要恢复，实际验证 OCR 不重复、索引丢回执和拍品断点续传。H36 在日常库核对 0014 结构，未投递新作业。 | 已验证 | 三图按动作、步骤和质量快照恢复，PG 加模拟远端注入八处中断 |
| I2-04 | §5.3 独立入库进程、健康检查、专用配置及受限文件卷 | `ingestion/cli`、`ingestion/worker` · ingestion_store、ingestion_recovery | H35 [ingestion-queue.test.mjs](../tests/integration/ingestion-queue.test.mjs) 独立宿主机文件进程实测暂停、心跳、强制终止、重启与过期租约接管。仅通过标准输入将当次字节传入只读禁网容器。 | 已验证 | 只读输入卷、禁网解析，真实子进程失联接管，健康与暂停分测 |
| I2-05 | §5.5 统一记录项、步骤、外部引用、复核和作业汇总，区分部分成功 | `ingestion/store` · ingestion_store、ingestion_files | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 批次中失败、暂存、需复核三项各一。文件和拍品按作业查步骤、动作、引用、修订及计数。 | 已验证 | 同一真实 PG 批次失败、暂存和需复核各一，仅失败项重新领取。外部输入为受控数据 |

## I3

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I3-01 | §5.3–5.4、DEC-029 Docling 解析文字 PDF、DOCX，位置可回查 | `ingestion/files` · ingestion_files | U [ragflow-stage.test.ts](../apps/ingestion/src/ragflow-stage.test.ts) 覆盖页、段和表格。H31、H32 [docling-live.test.mjs](../tests/integration/docling-live.test.mjs)、[release-live.test.mjs](../tests/integration/release-live.test.mjs) 验证真实解析与外部切片读回。范围限文字层和 DOCX | 已验证 | 真实 Docling PDF 页和 DOCX 段落、表格往返与位置 |
| I3-02 | §5.4 序号、位置、内容摘要一致，破损或空白页阻止正常暂存 | `ingestion/files`、`ingestion/segments` · ingestion_files、ingestion_agent | U [queue.test.ts](../apps/ingestion/src/queue.test.ts)、[ragflow-stage.test.ts](../apps/ingestion/src/ragflow-stage.test.ts) 拒绝漏段、重复引用和坏页，H32 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 核对读回位置 | 已验证 | 空白、破损、段落摘要及位置校验，扫描件另测 |
| I3-03 | §5.1、§5.4 规则与公告按章节、条款和表头切片，保留父子关系 | `ingestion/segments` · ingestion_files | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 验证按章、条款和跨页表头拆分及继承，Word 按标题节点保留层级，真实 Docling 段落和表格共用同一章。 | 已验证 | 章节与表格继承，真实混排 Word 保留章节、费用 |
| I3-04 | §5.6 细化语义切片，识别“前款”和例外，决定补上下文或合并 | `ingestion/agent`、`ingestion/segments` · ingestion_agent | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 前款、例外需要同章且范围兼容。合并只拼接原文并保存两端位置。真实模型对漏召回做局部合并，见 I8。 | 已验证 | 章界与范围拒绝越界，真实合并前款与例外见 I8 |

## I4

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I4-01 | §5.4 检查输入类型、大小、页数和解压上限，隔离指定范围冲突 | `ingestion/files`、`ingestion/agent` · ingestion_files、ingestion_agent | H35 [docling-live.test.mjs](../tests/integration/docling-live.test.mjs) 禁网容器拒绝文件超限、101 页、错误格式、压缩包条目或解压大小超限。U 核对注入及 OCR 前后专场冲突。 | 已验证 | 大小、错格式、2001 个压缩包条目、超过 32 MiB 解压量和 101 页解析结果均拒绝，另验 OCR 前后范围 |
| I4-02 | §5.4 可信模板固定执行，同一批次不逐行重复规划 | `ingestion/agent`、`ingestion/worker` · ingestion_agent、ingestion_files | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 模板须由可信清单显式指定，版本和内容绑定。可信规则不做分类，未标注、混合或异常按证据分支。 | 已验证 | 模板跳过分类，混合样本另决策，六件可信拍品模型数为零 |
| I4-03 | §2.5、§5.4 模型对未知或混合样本分类，选择受限工具或求助 | `ingestion/agent` · ingestion_agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 真实模型对未知规则 PDF 选 use_clauses，对混排 Word 选 use_tables。主机拒绝工具状态无效、范围冲突及越权。 | 已验证 | 未知文档选择条款，混排 Word 实模选择表格，求助和非法动作阻止 |
| I4-04 | §5.4 只对异常页 OCR 或重提取表格，正常空白页不误修 | `ingestion/agent`、`ingestion/files` · ingestion_agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 30 页真实解析与 OCR 仅读第 8、9、10、17 页，其他 26 页摘要不变。表头恢复和缺失拒绝为受控反例。 | 已验证 | 30 页实模及 OCR 确认四页，其余 26 页原文一致。表头重提、声明空白页用受控用例 |
| I4-05 | §5.4、§5.6 根据反馈改变下一步，连续无改善或预算耗尽停止 | `ingestion/agent`、`ingestion/feedback` · ingestion_agent、ingestion_recovery | H35 [document-agent.test.ts](../apps/ingestion/src/document-agent.test.ts) 同一异常返回改善、无改善、帮助及预算不足时分别验证下一步。真实试验检索仍失败即送审。 | 已验证 | 实模调整、无改善和超预算停止，未通过不发布 |
| I4-06 | §5.5 复核报告列位置、原因和备选动作，修订后重新核验 | `ingestion/cli`、`ingestion/store` · ingestion_store、ingestion_agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 位置、原因、可选操作和上个版本可查。修订键隔离，错误来源被拒，同源修订重新暂存并需另行审核。 | 已验证 | 定位问题、修订关联、重验与独立审核见 M3 |

## I5

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I5-01 | §5.2 结构化 CSV、JSON 校验拍品身份、同场编号和来源，错误定位到行 | `ingestion/files` · ingestion_files | U [lot-input.test.ts](../apps/ingestion/src/lot-input.test.ts)、[lots.test.ts](../apps/ingestion/src/lots.test.ts) 检查多行引号、冲突 ID、错链和行级失败。F [lots.test.mjs](../tests/fixtures/guardian-autumn-2026/lots.test.mjs) 核对公开样本 | 已验证 | 行级问题、来源、同场冲突与部分成功，既有目录受保护 |
| I5-02 | §5.2、DEC-029 复用 RAGFlow 的 ES，独立拍品索引与只读别名 | `ingestion/indexes`、`targets` · targets、compatibility | H32 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证隔离索引。H33 新增 30 件，35/35 定位及详情，核对每件 1024 维向量及新增正文摘要 | 已验证 | 共用 ES 实例，按库隔离临时索引、只读别名和清理，35 件原版核验 |
| I5-03 | §5.2 重复导入不重复向量化，元数据修正可复用向量 | `ingestion/indexes`、`ingestion/store` · ingestion_recovery、compatibility | U [lots.test.ts](../apps/ingestion/src/lots.test.ts) 统计向量请求和单件元数据变化，H32 [lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证重复导入 | 已验证 | 重复内容与改作者复用向量，改题名重新生成。三批真实向量调用 5、0、0 |
| I5-04 | §5.2、§5.5 批处理按原文、策略、模型版本断点续传，只更新受影响项 | `ingestion/worker`、`ingestion/store` · ingestion_recovery、ingestion_store | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 验证独立行恢复、抽取和嵌入版本缓存、断开回执、取消与修订。重复导入保留其余四件。 | 已验证 | 行级重试、版本键、损坏引文复核、断点接管 |
| I5-05 | §5.1–5.2、§5.6 提取范围与作品字段，逐字段保存原文位置、引句和来源 | `ingestion/features`、`ingestion/files` · ingestion_agent | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 实模核对《有余图》5 项。长图录分段、上款与作者分离、年龄不推年代另测。明示范围按原文提取位置和引句，不将清单标注算入抽取率。 | 已验证 | 逐条证据和原文位置，2608 实模末轮 5/5，范围与身份用受控反例 |
| I5-06 | §5.2、§5.6 模型推断和事实分开，推断只辅助召回或加权 | `ingestion/features`、`agents/lot_search` · ingestion_agent、catalogue | H35 [lot-features.test.ts](../apps/ingestion/src/lot-features.test.ts) 事实逐字核对，推断只能参与辅助排序。无依据标签和同名人物不能进入答复。实模标签在 0～1 个之间波动。 | 已验证 | 事实与推断分开，推断不作答复事实。无主题准确率分母 |

## I6

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I6-01 | §5.4–5.5 候选外部写入后定向读回，切换前旧版仍可查 | `ingestion/indexes`、`ingestion/release` · ingestion_store、targets | H32 [release-live.test.mjs](../tests/integration/release-live.test.mjs)、[lot-live.test.mjs](../tests/integration/lot-live.test.mjs) 验证候选、发布、替换、旧版失效与撤回。H33 核对旧 5 件版本不变。H36 两个 Worker 各按原版本读回 35 件，未重建索引。 | 已验证 | 双索引实测替换前后、撤回和读回，见 joint |
| I6-02 | §5.5 审核绑定完整语义摘要，按生效期、预期旧版本和序号切换 | `ingestion/release` · ingestion_store、ingestion_recovery | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 分别变更角色、渠道、场次、单件，旧审核不能转移。验证延迟越过有效期、迟到发布、摘要篡改与并发切换。 | 已验证 | 篡改角色、渠道、场次和单件分别导致审核摘要失效，过期及并发竞争无越权切换 |
| I6-03 | §5.4、§7.3 候选的索引和抽样检索均合格，失败时不影响原有效版 | `ingestion/feedback`、`ingestion/release` · ingestion_recovery、ingestion_store | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 核对全文片段及首中尾与例外抽检，读回失败、探测超时不推进生效指针，旧版仍可用。 | 已验证 | 读回与样本检索失败阻止生效，旧指针保留。真实样本见 M3、M5 |
| I6-04 | §5.5 新交付逐次校验版本，旧内容不能被 FAQ、预览、重试或历史引用重新带回 | `repositories/dispatch`、`agents/faq` · dispatch、policy、coordination、forms | H35 [knowledge-versions.test.ts](../apps/api/src/adapters/knowledge-versions.test.ts) 正式读库故障与撤回阻断新交付，含生成中 FAQ、预览、取消、重试、过期选择和跨轮指代。既有历史消息单独保留。 | 已验证 | 撤回与交付竞争，预览、重试、FAQ、引用拒绝，保留已交付内容 |
| I6-05 | §5.5 外部超时先对账，撤回后异步清理，晚到写入不能复活 | `ingestion/release`、`ingestion/indexes` · ingestion_recovery、targets、ingestion_store | H35 [lot-agent.test.mjs](../tests/integration/lot-agent.test.mjs) 模拟回执丢失、真实 PUT 后取消，清理复跑、共享引用保护和延迟写入对账。RAGFlow 空集丢回执另验。 | 已验证 | 回执缺失先对账，晚到写入与重复清理，跨库保护实测 |

## I7

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I7-01 | §5.5、§7.3 同时运行批量写入和在线查询，记录检索时延 | `ingestion/worker`、`chat_worker` · ingestion_store | H32 [joint-load.test.mjs](../tests/integration/joint-load.test.mjs) 单客户端、两条合成题。基线 30 次 P95 为 67.6 ms，并行时 138 次 P95 为 67.9 ms。仅验证这组检索对照 | 已验证 | joint.py 真实 6 问与 6 件同时运行，完成 P95 为 3207 ms |
| I7-02 | §5.5、§7.3 分开限流，持续负载下可暂停和恢复，给出可复现容量结论 | `ingestion/worker`、`chat_worker` · ingestion_recovery | H35 [task035-validation.md](task035-validation.md) 36 轮对话与 3 批真实发布，首答与整轮 P95 为 2034 / 2485 ms，ES 50 个观测点。5 项暂停后原批恢复。结论限本机配置。 | 已验证 | 三批各 5 条，暂停恢复，独立单消费者和在线双 Worker，36 问完成 P95 182 ms。结论限此负载 |
| I7-03 | §7.3、§7.5 统计每分钟处理量、每件成本、抽取质量、复核率、失败重试率和补救改善率 | `ingestion/store`、`evaluate` · evaluate、ingestion_store | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 文件与拍品分别报告分母、吞吐、Token、故障、重试、复核和改善。抽取正确性按独立标注样本核对。无单价或无分母返回 null。 | 已验证 | costs.py 按库和种类分别统计作业窗口、每件调用、Token、复核和补救。独立五段标注见 I5，无单价保留空值 |
| I7-04 | §7.5 用标注拍品 ID 报告 Recall@K、NDCG@K 和特征质量 | `evaluate`、`agents/lot_search` · evaluate | H35 [lot-retrieval-gold.json](../tests/fixtures/guardian-autumn-2026/lot-retrieval-gold.json) 35 件、16 组人工标注、115 个向量。四组 Recall@5、NDCG@5 与特征结果见本轮记录。未据此启用背景向量。 | 已验证 | 35 件 16 题，按 ID 核对四种排序和线上结果，特征单列，第 1 题漏召回 |

## I8

| ID | 来源与预期 | Python 模块 · 测试 | Node 对照样本与原验收 | Python 状态 | 实际与缺口 |
| --- | --- | --- | --- | --- | --- |
| I8-01 | 增补 §5.6 从候选生成带证据的改写、例外、跨段、否定和无答案题 | `ingestion/feedback` · ingestion_agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 真实生成改写、例外、跨段、否定及无答案。记录题源、版本、题答摘要与证据位置。无答案题逐窗盲查，存疑转复核。 | 已验证 | 五种真实生成题及题源证据检查，新一轮证据不成立阻止复测 |
| I8-02 | 增补 §5.6 固定人工基准与自动题分开真实检索，同题前后对照 | `ingestion/feedback`、`ingestion/probe` · ingestion_agent | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 人工和生成分组计量。真实索引复测保持题集摘要，人工题命中 0→1，自动可回答题命中 2→3。最终复测误引与无依据各 2→1，未发布。 | 已验证 | 首轮人工召回 0→1、自动 3→4，自动通过 3/5 不变。v5 同题复测自动通过 2/5→4/5 |
| I8-03 | 增补 §5.6 定位漏召回原因，只修受影响单元，复测并保护固定集 | `ingestion/agent`、`ingestion/feedback` · ingestion_agent、ingestion_recovery | H35 [release-live.test.mjs](../tests/integration/release-live.test.mjs) 真实缺例外触发相邻合并及同题复测，仍有缺口而转复核。U 验证成功改善、基线回退、仅答错不改索引和无关段不变。 | 已验证 | 实模合并第 1、2 页后复测，否定题退步或仍缺证均被拦。已区分改善未达标和无改善，修正用受控反例 |

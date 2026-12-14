# TASK-035 r1 验证记录

2026-12-14，H35。基线 `6c19484` 加本轮工作区。详见[需求矩阵](requirements-matrix.md)、[实际架构](architecture.md)、[本机操作](local-development.md#task-035-入库与验证)。验证对象是本地代码。TASK-035 验证时日常环境为 0013，未切换镜像、迁移数据库或发布新资料。后续升级见 [TASK-036](local-development.md#task-036-日常升级)。所有联调使用临时资源，浏览器为无头 Chromium。

## 在线协作与恢复

- [调度回放](../tests/integration/task-dispatch.test.mjs)在独立 PostgreSQL 空库运行。无效 ID、字段、权限和循环依赖不能触发越权工具。任务总数、预约个数、执行槽、领取次数与底层调用各自计量。两 Worker 竞争最后一次领取只有一个成功，用户显式重试沿用余量。协议反例见[测试](../apps/api/src/agent/dispatch-protocol.test.ts)。
- 真实规划对照用四个固定输入，覆盖详情、独立双问、推荐与关联规则、远程参与。三组均覆盖预期约束。最新一次详情与双问在默认路径分别为 1467 和 287 ms，依赖路径分别为 1626 和 5243 ms。复杂推荐本次发生二次调用，用时 14118 ms，保留该波动。实模结合受控条款，4 次工具和 1 次判断后仅推荐 1 件，另一件待确认。通用远程问题区分网络和电话，预算内优先核实两场。复杂限制和超出覆盖范围的对象不承诺可参与。
- 目录使用 1 个拍卖会、44 个专场，5 项一页共 9 页。查询核对日期、品类、排序、覆盖与越界。真实问答一次返回 5 个专场和 3 个规则来源。拍品详情实测图录号 2608、上款、鱼数、否定、来源、其余 4 件相似作品以及再排除 1 件后的 3 件。相似参考的作者与用户指定的结果作者分别处理。
- A 为推荐，B 为独立通用条款，C 为依赖 A 的专场条款。回放 A → A+C → A+C+B，确认同场归组、引用去重和刷新。缺字段时主控校验用途、目标和计划版本。双 Worker 并发追加、成环、超过时限、撤回和综合判断失败不会使已交付的独立答案消失。
- [进程重启](../tests/e2e/support/dispatch-restart.mjs)使用真实 Fastify 和 Worker、受控业务引擎，两者同进程强制终止。新进程从库中恢复候选，仅重跑必要分支。另验跨会话、过期、预约已填写时点选以及无证据和技术故障的分流。取消保存、预览和重试重新校验版本。旧答复已交付的历史内容不追溯擦除。
- [旧版交接](../apps/api/src/repositories/workflow-handoff.ts)使用 `c4c3ac88b4b32a3820f5cd9b978dee2297f52405` 的两个真实旧调度仓库模块，验证旧失败运行重试、排空、旧协议窗口独占及解除锁后恢复。没有回退日常数据库或整个部署。
- [追踪探针](../tests/integration/agent-live.test.mjs)用协调与两个任务进程、回环测试接收端验证 traceId 和不同 span。内存导出器对照 503、退避、成功的尝试归属、两个模型调用、一个工具调用和 8 Token。未把内容发送到日常观测项目。

## 入库决策及反例

下表将同一测试的作业与项目合并为场景名。重放可用 status 中的 jobId、itemId、attempt、sequence、decisions、actions、budget 和 reports 联查。文件图的默认预算为每项 16 次模型、48 次工具，事件另计。每个局部动作先由模型选择，再由程序校验工具结果，最多一次工具和两轮决策。发布工具不在模型允许列表中。

| 场景 | 观察、允许动作与实际选择 | 可核查结果 |
| --- | --- | --- |
| 可信规则、未知 PDF、混排 Word | 可信规则不调用分类。其他样本允许 use_clauses、use_tables 或求助 | 实模对 PDF 选条款，对 Word 选表格。范围不符、跨页 OCR 后冲突或指令文本转复核。工具报告 missing_table 时，即使模型确认仍被阻止 |
| 扫描 PDF | 30 页合成文档，第 8、9、10、17 页无文字层。每次只授权指定页 OCR、表格重提或求助 | 真实 Docling、DeepSeek 和 Tesseract 共 4 次 ocr_page、8 次模型调用，其余 26 页摘要不变。仅统计此图时剩余 8 次模型和 44 次工具。失败后降至 1 次模型额度重新领取，成功动作复用，新调用被拒 |
| 表格与条款 | 缺表头可重提，跨页表可合并。同章前款和例外可选择补上下文、保留分段或求助 | 受控响应验证表头恢复、无改善、错页和跨章禁止合并。未证明各种扫描表格的识别准确率。合并保留原文和两个锚点 |
| 资料范围与拍品特征 | [明示范围](../apps/ingestion/src/scope-evidence.ts)保存位置及引句，和操作人清单分开。自由描述允许抽取、核实证据、修正或送审 | 真实《有余图》在固定作者输入下核对上款、来源、数量、否定、年龄 5/5。受控反例覆盖同名、长描述、伪造引用、年龄不能推年。实模推断标签出现过 0 和 1 个，不能当作稳定事实 |
| 修订与异常恢复 | 内容缺陷需同源修订，技术失败定向重试。空集创建丢回执、ES 写入后立即取消、清理失败可重复对账 | 同一份普通提交和修订得到不同作业，错误上游被拒，修订重新暂存且发布仍需审核。旧内容继续复核。其他作业引用和当前指针不被删除 |
| 进程隔离 | 主机 Worker 暂停后不领新项，重新启动后重读控制文件 | 仅终止测试子进程。过期租约换人，旧令牌失效。受控工具执行 15.5 秒时 6 秒租约持续续期。拍品真实批次暂停时 5 件待领、动作 0 条，恢复原批后 5 件暂存 |

[真实文件测试](../tests/integration/release-live.test.mjs)曾出现自动 PDF 人工 1/1、生成 2/2，达到候选状态。另一次分组计量时共 6 次模型请求、2351 输入和 309 输出 Token，其中人工作答 315/31、自动作答 395/69。该次仍有答错，结果为复核。两次采用的生成题不同，不作前后效果对照。未设单价时货币成本为 null。

最新分组复验中，普通 PDF 通过人工 1/1 与生成 3/3，6 次模型调用共 2388/256 Token，仅生成待审核候选。每次自动题单独冻结，下面使用另一份带例外与否定的资料。

### I8 同题对照

合成原文含保证金、受邀豁免和不得转借证件。模型实际生成同义改写、例外、跨段、否定和无答案题各一。盲核无答案题后，冻结一个人工题和五个自动题，使用同一候选范围、查询和参数。RAGFlow 召回上限 10，阈值 0.2，文本权重 0.7，按前三条给评分模型。命中要求全部预期证据都可读，回答还要通过原句和答案核验。

| 题集 | 修复前命中 | 修复后命中 | 修复前答对 | 修复后答对 | 两轮误引、无依据作答 |
| --- | --- | --- | --- | --- | --- |
| 人工例外 | 0/1 | 1/1 | 0/1 | 1/1 | 均为 0 |
| 自动题 | 2/4 | 3/4 | 2/5 | 2/5 | 均为 0 |

上表为首组完整对照。模型选择 merge_context，实际重建两条相邻片段，保留第三段。自动集仍有答错和漏召回，最终 no_improvement 转复核。

**最终复测**　同一份合成资料重新出题后，人工命中和答对仍从 0/1 到 1/1，自动可回答题命中仍从 2/4 到 3/4，自动题答对从 2/5 到 3/5。自动题误引、无依据作答分别从 2 次降到 1 次，二者可能命中同一条，不能相加。仍有一道漏召回和一道误引，留在复核状态。另一次独立重复在盲核阶段因证据不足直接隔离，没有进入对照。受控测试分别覆盖全部改善、原人工题回退、仅答案错误不重建和伪无答案。服务故障单列为失败。真实模型没有保证每次都通过，也没有自动发布。

## 真实资料边界

[中国嘉德《中国当代书画》官方图录第 9 页](https://www.cguardian.com/images/GD-2026-CN006/pdfbooks/GD-2026-CN006-008-031.pdf#page=9)包含本次拍卖会 APP 保证金说明。仅取该页对应段落，核对文件 SHA-256 `ab9d9bbcb31b26e2e318bbd6d89c4960b23f46cea5c8dd008668447e1e588b85`。测试暂时绑定该场和线上渠道，检查金额、出处、异场和现场负例。测试时间窗仅用于隔离检索，不能推断官方长期有效期、现场要求或逐件适用性。未将整份 PDF、原文或测试金额写入日常知识库。复现依赖官网可访问且内容未变。

## 基准与负载

[脱敏逐轮记录](../evals/benchmarks/task035.json)使用[三道标注题](../evals/benchmarks/customer.json)各跑两次。首答和 completed 整轮分别统计，失败仍计入目标分母。这组 P95 等于样本最大值。

| 方案 | 达标 | 首答 P50/P95 ms | 完成 P50/P95 ms | 完成样本 |
| --- | --- | --- | --- | --- |
| 旧 API | 0/6 | 4134 / 6926 | 2537 / 6926 | 4 |
| 测试专用单 Agent | 1/6 | 3434 / 13674 | 3434 / 13674 | 5 |
| Supervisor 空载 | 6/6 | 773 / 908 | 773 / 1375 | 6 |
| Supervisor 并行发布 | 6/6 | 631 / 2093 | 948 / 2603 | 6 |
| Supervisor 并行恢复 | 6/6 | 959 / 2188 | 1272 / 3034 | 6 |

前三组各调用模型 10、18、6 次，读取 7、13、28 次，输入/输出 Token 为 14377/4818、15523/1107、2900/158，重复为 0、0、4/34，超时均为 0。单 Agent 有一次 RUN_FAILED 未查明原因，一条无依据回答命中规则。Supervisor 空载路由和依赖 6/6，绑定、澄清恢复和引用各 2/2，串用 0/6，保证金无依据作答 0/2。测试专用单 Agent 不作为产品入口。

- 追加持续样本以 3.15 秒为最小访客间隔，3 道题各 12 轮。36/36 达标，首答 P50/P95 为 848/2034 ms，完整为 976/2485 ms。36 次模型、168 次读取、24 次重复、零超时，输入/输出 17400/912 Token。3 批真实拍品发布、检索、替换和回收耗时 46.419、34.385、35.111 秒。ES 50 个观测点，内存从 1746 MiB 到峰值 1753 MiB，CPU 采样峰值 31.86%。未设置最小间隔的初次尝试触发创建访客的 429，未放开服务限流。
- 独立单客户端检索基线 30 次，发布期间 237 次，均未失败。P95 从 53.3 ms 变为 65.9 ms。另一次 5 件可信列暂存窗口为 7588 ms，折算 39.54 件/分钟，模型 0 次，复核、技术失败、重试均 0/5，没有补救分母。复验同批次窗口 8886 ms，折算 33.76 件/分钟。两次都不含建库、审批和回收。恢复组使用真实 PG 与模拟 ES 回执丢失。进程存活时间不等于每个查询都和写操作同时发生。
- 35 件公开样本、[16 组标注](../tests/fixtures/guardian-autumn-2026/lot-retrieval-gold.json)，115 个向量、29 个背景字段。按整文向量、作品向量融合全文、加入背景、重排依次得到 Recall@5 / NDCG@5 为 1.0000/0.9873、0.9375/0.9044、0.7813/0.7532、0.9375/0.9325。没有证据支持把背景向量作为默认方案。
- 以上结论适用于当前本机、每种资源默认 1 个槽和小批工作负载。没有测得生产容量上限、真实 ES 宕机恢复时间或 Docling 长期满载下的服务水平。

## 如何复验

先按[开发手册](local-development.md#task-035-入库与验证)准备构建、服务和两个本地解析镜像。以下为在根目录执行的 PowerShell 示例。每组真实联调使用独立终端，服务繁忙时按组顺序运行。模型测试消耗所配置账户的 Token。独立空库用例每个文件都需要一个不同的、新建的本机 `gard_e2e_*` 数据库，以进程变量 `GARD_E2E_DATABASE_URL` 指定，不能指向日常库。

```powershell
pnpm check
pnpm format:check
pnpm eval -- --validate
pnpm eval
# 完整浏览器业务回归使用单独新建的 GARD_E2E_DATABASE_URL 空库
pnpm test:e2e
node --test tests/integration/benchmark.test.mjs tests/fixtures/guardian-autumn-2026/lot-eval.test.mjs

# 每个测试文件单独设置新的空库
$env:GARD_LEGACY_REHEARSAL='1'
$env:GARD_LIVE_DISPATCH_PLANNING='1'
node --env-file=.env --test tests/integration/task-dispatch.test.mjs
# 换一个空库
node --env-file=.env --test tests/integration/ingestion-queue.test.mjs
# 换一个空库
node --env-file=.env --test tests/integration/checkpoint-concurrency.test.mjs
```

以下各组脚本自行管理临时库或索引。新开终端，不设置日常发布开关。

```powershell
$env:GARD_LIVE_AGENT='1'
$env:GARD_TRACE_PROBE='1'
$env:GARD_LIVE_DOCLING='1'
$env:GARD_LIVE_CATALOGUE_TERMS='1'
$env:GARD_LIVE_INGESTION_AGENT='1'
node --env-file=.env --test --test-concurrency=1 tests/integration/agent-live.test.mjs tests/integration/docling-live.test.mjs
$env:GARD_LIVE_RELEASES='1'
$env:GARD_LIVE_OCR='1'
node --env-file=.env --test --test-concurrency=1 tests/integration/release-live.test.mjs
```

```powershell
$env:GARD_LIVE_LOT_RELEASES='1'
$env:GARD_LIVE_LOT_QUEUE='1'
$env:GARD_LIVE_LOT_AGENT='1'
$env:GARD_LIVE_LOT_ORPHANS='1'
$env:GARD_LIVE_LOTS='1'
node --env-file=.env --test --test-concurrency=1 tests/integration/lot-agent.test.mjs tests/integration/lot-live.test.mjs
$env:GARD_LIVE_LOT_EVAL='1'
node --env-file=.env scripts/lot-eval.mjs .local/task033-lots.json
```

拍品评估依赖 TASK-033 的本机 30 件正文文件及仓库内原 5 件。最新一次真实模型在原文校验后记录 lot_invalid_evidence，第二轮记录 lot_verified_after_correction，5 项事实均命中，共 1293/393 Token。该用例刻意模拟 PUT 回执丢失，重试只复用已核实步骤。另一个用例使用真实 ES，在 PUT 后取消并对账，重复清理为零。

```powershell
$env:GARD_LIVE_JOINT='1'
node --env-file=.env --test tests/integration/joint-load.test.mjs
$env:GARD_LIVE_BENCH='1'
$env:GARD_BENCH_REPEAT='2'
foreach ($mode in 'legacy','single','supervisor','concurrent','recovery') {
  node --env-file=.env tests/integration/benchmark-run.mjs $mode
}
$env:GARD_BENCH_SUSTAIN='1'
$env:GARD_BENCH_REPEAT='12'
node --env-file=.env tests/integration/benchmark-run.mjs concurrent
```

基准输出为已脱敏的行、汇总和资源记录。首组对照固定在仓库中的 JSON，追加持续样本单独记在本文。模型生成和延迟会波动。通过条件是核对证据、预算和停止行为，不保证每次生成相同文本。

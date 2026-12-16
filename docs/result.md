# TASK-041 r1 · Supervisor 实验结果

2026-12-16，待验收。依据[任务](task.md)与 [DEC-037](decisions.md#dec-037-supervisor-独立实验)，从 Python `3c04bba` 切出并关联本地工作树 `codex/supervisor-ab`。未推送、合并、部署或向 Work 发送内容。原任务和结果逐字保留在 [TASK-040](history/TASK-040)。

## 结论

[实验复盘与简历示例](task041-supervisor-ab.md)给出原题、配对统计、额外数据库观察和复现步骤。采用开发集配对回放，没有真实用户分流。严格合格要求 15 秒内交付，依赖、返回作品、逐项范围、缺证处理、材料原文和无预约副作用都满足。

| 目标样本 | 严格合格 A → B | 终态 P50 | 全程超时 | 控制题 A → B |
| --- | --- | --- | --- | --- |
| [正式](task041-pairs.jsonl) · 5a5eeed | 9/16 → 7/16 | 7,855 → 692 ms | 4 → 0 | 4/4 → 4/4 |
| [追加探索](task041-refined.jsonl) · e644c7e | 9/16 → 16/16 | 8,371 → 646 ms | 3 → 0 | 3/4 → 3/4 |

首版减少等待但出现提货资料附带条件费率及一次分类转澄清。追加版本在委托提货子任务中补问代领所需的授权材料和证件，保持同一评分。探索中双方都合格的 9 对请求，逐对节省时间中位数为 7,175 ms。控制组仍有失败，追加探索依赖同一开发集。不能外推线上效果，默认继续使用 A。

## 变更与验证

- [主控](../backend/src/gard/agents/supervisor.py)和[组合识别](../backend/src/gard/agents/compound.py)在开关 B 下由宿主编译依赖，将模型选择收窄到推荐主体分类。分类不确定、局部超时和无效结构时澄清并保留独立提货。完整规划回退时校验已识别的拍场依赖。权限、工具、协议、存储、原服务配置未变。同步根目录与后端 README、[架构 v42](architecture.md)、[矩阵](python-matrix.md)、[任务](task.md)及本记录。
- 两组真实环境由 [Compose](../backend/acceptance/compose.supervisor.yaml) 与 [启动脚本](../backend/acceptance/supervisor-stack.mjs) 创建。三批均使用同一镜像 `sha256:8123c8892620ab5befeb9e27366e7a3978dea6ddcadc0d4054af48c8e27461cc`，只读挂载对应批次源码。每次两侧共用同一份内存 SQL，核对导入后 1 个拍卖会、44 个专场、56 个发布头、56 个版本，访客、运行、检查点均为零，两名 Worker 各持锁。三批导出摘要前缀依次为 `13ce8b608008`、`ffb11365363a`、`7cf4263b3be0`。这些摘要仅用于同批两侧一致性检查，不代表外部检索索引的内容摘要。首次启动发现只读容器层无法注入 Compose 密钥，保留源码只读挂载并重建临时容器。未把服务凭据、客户内容或模型私有推理写入仓库。
- [live.py](../backend/acceptance/live.py) 只增加两个回环实验端口。[回放器](../backend/acceptance/supervisor_ab.py) 读取调度、执行结果、消息和摘要日志。真实 API 走合成请求，续问、恶意提案、超时纠偏及权限边界另用模拟验证。未启动额外前台浏览器。
- 运行 `node backend/acceptance/supervisor-stack.mjs up G:\Agent-Demo`，每批各跑 `python -B backend/acceptance/supervisor_ab.py .local/ab-<批次>.jsonl` 后单独归档，分别为 first、final、refined。首批预热次数与评分局限、追加探索依据见[预案](task041-protocol.md)。每批 40 行，共 120 次计分请求，预热及题外冒烟不计。未重跑数据迁移、Docling、入库、前端或整套 Python 全量验收。
- `ruff check --extend-ignore EXE002 src tests alembic acceptance` 和 `ruff format --check src tests alembic acceptance` 在预置镜像通过，93 个文件。首批断网有两项依赖数据库而跳过，随后 `node backend/acceptance/supervisor-stack.mjs qa` 使用第三个专用库，最终 QA 组 152 项全过，无跳过。用 [统计器](../backend/acceptance/supervisor_report.py) 对两个正式计分文件复算一致。试跑仅按历史评分留档，最新统计器会拒绝旧版行。
- `node backend/acceptance/supervisor-stack.mjs stop` 后两组无运行容器。日常 API 与两名 Worker 启动时间未变，3001 的 ready、5173 的 chat 均返回 200。未写入日常队列、发布数据或替换现有模型配置。

## 独立复核与开放项

- 独立测试补充[反例](../backend/tests/test_supervisor_ab_guards.py)。独立只读评审对照设计、矩阵、规划器、评分、测试和隔离方式。首次指出回退漏绑、数量被当作人名、提早断流、漏记失败、预热与引用核验不足。补上约束，改为逐轮预热，断流失去终态计量，失败保留，补充[评分反例](../backend/tests/test_supervisor_ab_score.py)。[首批](task041-pilot.jsonl)不参与正式比较。
- 复审确认正式双过只覆盖两段请求，指出摘要不能证明金额来源、旧评分混入风险，以及不符合组合语法的表述仍可漏绑。报告补充了额外 SQL 的范围与结果。抽离“对应/相应”条款约束，B 在完整提案中也校验，首次有误则纠偏，再次失败则澄清并保留可识别的独立问题。[四个反例](../backend/tests/test_supervisor_compound.py)在修复前均未触发纠偏，修复后校正一个把“保证金”截成“证金”的测试输入，再全部通过。
- 回放后的修复 `ee3bd7e` 已重启 B 的两个临时 Worker，单独复查原题合格、数量题实际生成 `limit=2`、知识任务绑定拍场、无草稿。两条不计入回放，未对最后一次防护改动重跑全批。错误提案纠偏靠模拟验证，未声称实模在这次冒烟中经历纠偏。末次修复由主代理复验，未做第三轮独立评审。
- 82 行中 80 项沿用原证据范围内已验证。**P2-02、P2-03 部分实现**。A 在省略“场”时可能接受无绑定提案，复杂请求还有超时与交付问题。B 的验证限于实验分支和约定问法。其他状态均 0，历史金标的一道召回不足和离线补救否定题仍需复核。后续建议单独准备未参与调试的保留题并检验适用金额、跨轮、口语变体和风险场景。

### TASK-041 r1 文档补记

2026-12-16，基线 `850359b`。在 [DEC-037](decisions.md#dec-037-supervisor-独立实验) 追加两次配对、适用边界与未切换默认版本的说明，同步[任务记录](task.md)。`python -B backend/acceptance/supervisor_report.py` 分别复算 pairs、refined 两份 JSONL，合格数、时延、超时和控制题结果与上表一致。断网容器以合成请求调用 `supervisor.plan`，在完整模型调用处停止，核对简单图录直达、组合分流、空格、历史与新主题回退。通过 `checked` 确认错误编号、缺失明确专场绑定与循环依赖均被拒绝。仅做文档和定向检查，未修改业务代码、重跑实模或调整矩阵状态。

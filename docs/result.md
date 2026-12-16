# TASK-038 r1 · Python 首轮迁移验证

## M0 · Node 基线

2026-12-16，按 [DEC-034](decisions.md#dec-034-python-并行迁移与首轮范围) 从 `node-v1.0`（`ad124cc`）建立 `codex/python-backend`。原工作区 G:\Agent-Demo 在 main，保留未跟踪的 customer-agent-workflows.pdf。原镜像 gard-agent:task036 和 gard-agent:local 均为 `sha256:8e5504c773ce4944c77eaabc842b43db8fa306d5d073bcaaf62e94d9bbebce53`。日常 PostgreSQL 19 的 15 条迁移截至 0014。Node 版本、样本与复现命令见[手册](../backend/README.md)，全量 ID 见[迁移矩阵](python-matrix.md)。

- [白名单](../backend/baseline/manifest.json)于 UTC 03:57:22 在同一只读快照记录 1 场拍卖会、44 个拍场、56 个来源与 56 个版本的摘要，以及 54 个有效版本。影子三表和离线原文件引用均为空。两份 12 月 6 日日程快照已审核、到期且未发布，保留其状态。原种子、规则、源码迁移、评测和样本共 57 份，另核对一份本地原件。
- 离线安装锁定依赖并构建成功。在独立实例 55433 用 Drizzle 建 0014 对照库。任务调度 26/26（6.41 秒）、检查点 1/1（2.05 秒）、入库队列 6/6（20.15 秒），均用独立空库。时长为本次测试套件总耗时。原 [TASK-035](task035-validation.md) 持续样本 36/36，首答 P50/P95 为 848/2034 ms、完成 976/2485 ms，属历史实测，未重跑写入负载。
- [HTTP 与 SSE](../backend/baseline/replay/node.json) 记录 13 次请求、13 条运行事件和 14 条会话事件。202、重复 200、冲突 409、取消、身份与来源拒绝、分支顺序、无效游标及 6/7 两处续传各 7 条均复测一致。合成结果不代表真实模型或浏览器验收。

## M1 · 新库与只读验证

**本轮待验收。** M0 提交 `575a560`。M1 在独立工作树实施。实际命令、服务边界和重复执行方法见 [backend/README.md](../backend/README.md)。[架构 v39](architecture.md) 记录双版本边界，[上一轮交接](history/TASK-037/r1-01-result.md)原样保留。

| 核对项 | 实现与本机验证 |
| --- | --- |
| 依赖和执行 | [pyproject.toml](../backend/pyproject.toml)、[uv.lock](../backend/uv.lock)、CPython 3.13.15、uv 0.12.17。Windows 应用控制拒绝启动 Alembic 入口和加载 SQLAlchemy 原生模块，错误 4551。保留系统策略和 Python 3.14。用同一把锁按哈希安装 Linux 依赖，实测在固定版本的独立 Python 容器中完成。没有声称 Windows 原生进程通过 |
| 基线与就绪 | [Alembic](../backend/alembic/versions/m1_0014.py) 在空 gard_python 实际执行 DDL。[结构摘要](../backend/baseline/schema.json)取自另一个空库执行 15 次原始迁移的结果。[比对器](../backend/src/gard/db/snapshot.py)另与日常 0014 实际结构核对。23 表、202 列含类型及默认值、240 约束、55 索引、3 函数、4 触发器一致。就绪检查为独立命令，尚无 Python HTTP 入口 |
| 迁移边界 | 应用白名单 1 + 44 + 56 + 56 共 157 行，源和目标逐行相同。56 个审批摘要全部重新计算，54 个有效版本与 Node 快照、实时同刻读取一致。另 19 张 app 表及 3 张检查点数据表为空。独立 [AsyncPostgresSaver](../backend/src/gard/db/checkpoint.py) 在 workflow 初始化，写入、读取检查点、待处理写入和回滚后清空均实测 |
| 跨语言 | [摘要实现](../backend/src/gard/digests.py)与 [Node 金标](../backend/baseline/node.json)比对字段顺序、动作的二次序列化、数字及空值、空格与换行、非 BMP 字符、UTF-16 右开边界、版本与向量键。逐片段复算已发布规则摘要，逐件复算拍品摘要和版本 |
| 真实 ES | [只读探针](../backend/src/gard/probes.py)经 auction_lots_read 命中 auction_lots_stage_v1 的 5 个专场共 35 件。Qwen/Qwen3-Embedding-0.6B，全部 1024 维。图录 2608 的[《有余图》](https://www.cguardian.com/auctions/item-detail?categoryId=GD-2026-CN006-008-024&auctionId=GD-2026-CN006&itemCode=2608)为齐白石，ID 1126060272，目录指向 gd-2026-cn006-008-024，原文包含“绘游鱼四尾” |
| 真实 RAGFlow | 2 个数据集、19 份有效文档、84 个片段。问题“竞买人如何办理竞买登记？”返回 10 条匹配。首条来自[嘉德注册客户计划](https://www.cguardian.com/help-center/buyers-guide?tabId=clientPlan)，版本“官网核对-2026-12-06”，片段摘要 `94a8c8407ec89708d85eca7cc7520b21942fbea801c1b26f6b41c4271944dfd3`。只验证引用链，未生成客服答案 |
| 隔离与复测 | gard-python 单独端口、凭据和卷。重新创建独立 PG 容器并复用该卷后，再跑 schema、checkpoints、ready、import、test、verify，行数一致。pytest 41/41，Node 快照比对、回放、ESLint 和 Prettier 通过。Ruff 格式和规则通过，排除 Windows 挂载默认执行位造成的 EXE002 误报 |
| 日常环境 | UTC 03:50 至 04:08 前后核对，原 API、两个 Worker、PostgreSQL 的容器标识、镜像和启动时间均未变，重启次数仍为零。3001 的 ready 正常，仍为 44 拍场、35 件拍品、19 份有效文档。未启动新业务 Worker，未写日常业务数据、重建索引、覆盖检查点或切换服务 |

## 独立复核和修正

- 独立测试在独立 PG 与 Fastify 上生成、重放合成金标。主执行者复跑并复核脱敏记录。独立设计评审从计划、设计、决策、82 个 ID、Node 源码与测试反查覆盖，核实资产和游标。独立数据库安全评审检查白名单、隔离、事务和凭据路径。两个评审均为只读审查，未替代主执行者的实跑。
- 按反馈补齐检查点读写列、float32 向量边界、片段布尔值、通用范围、适用人群及最低相似度。错误数据库地址和非法认证头采用固定报错。修正参考库初始化和容器命令。复测覆盖表结构漂移、三个检查点表各自缺列、未批准、过期、未来生效、撤回、替换、指针错误及事务回滚。此前仅 knowledge/README.md 在旧工作树为 CRLF，按 Markdown 换行核对后 57 份一致，语料仍按原始字节检查。
- GitHub SSH 短时连接失败。文档提交、打标签和推送重试期间从同一标签建立工作树，随后核实远端 main 和 node-v1.0 均为 `ad124cc`。原工作区未带入 Python 改动。

## 余项与下一阶段条件

原 Node 矩阵 82 项保留历史验证范围。Python [跟踪表](python-matrix.md)中 P3-01、P4-01、P4-04、P7-01～03、I1-01～03、I5-02、I5-05、I6-02 共 12 项部分实现，70 项未实现。其余状态各 0。所有行完整验收仍开放，详细入口、样本和缺口逐项列出。未将存量读取计为 Agent、检索策略、发布事务或端到端问答验收。

M0～M1 无未解释的基线差异。后续获授权时先复核快照和有效期，再按 M2 做契约、Runtime 及最小真实查询链。M3～M7、双版本整体验收、容量实验、切换和清理未执行。迁移测试使用同步数据库事务与异步检查点，在线异步连接池与业务 API 留在后续对应阶段。

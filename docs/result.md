# TASK-040 r1 · 日常切换与时延分析

2026-12-16，待验收。范围见[任务](task.md)和 [DEC-036](decisions.md#dec-036-python-日常切换与时延分析)。最先推送 codex/python-backend 的 67aa1a9 并核实远端 main 为 ad124cc。后续部署修订仅提交到 Python 分支。没有合并、改默认分支、创建 PR、向 Work 发送资料或删除原数据。上轮移至[历史](history/TASK-039)。

## 本机日常已切换

- [Vue 入口](http://127.0.0.1:5173/chat) 经 3001 访问 Python。gard-daily API 和两个在线 Worker 运行 gard-python:daily-040，原 gard-local 的三个应用容器停止。保留 Node 镜像 gard-agent:task036、标签 node-v1.0、原 PG、RAGFlow、ES 和 TEI。5174 / 3002 仍是独立联调环境。部署、重启、入库和回退见[手册](../backend/README.md)。
- [脚本](../backend/daily-cutover.ps1)预检确认原 15 次运行均结束，入库无积压。停入口、确认排空后停止 Worker，复核无客户连接。完整与结构备份只写入 `G:\Agent-Demo\backups`。停写前 1797401715729，停写后 1797401847088。后者为 `gard_agent_pre040_1797401847088.dump` 和 `gard_agent_schema_0014_1797401847088.sql`，归档 134652 字节。验证目录、必要表和 pg_restore 全流到空设备。未做灾备覆盖还原。
- [run.mjs](../backend/run.mjs) 在新库独立初始化 Alembic 与检查点。停写后按同一事务时点、逐行摘要、发布指针和外部读回核对 1 个拍卖会、44 场、56 个发布头及 56 个版本。有效 35 件拍品、19 份资料、84 个片段。22 张运行及检查点表导入时为空。之后仅为日常冒烟新建访客与咨询。未导入旧消息、联系方式、预约、执行记录或隔离测试数据。
- 初次部署沿用了演练卷。独立复核指出 DEC-006 要求日常 PostgreSQL 绑定到 G 盘。排空并关闭新实例后，原卷只读冷复制到 `G:\Agent-Demo\data\postgres-python-daily`，比对全部 1427 个文件的路径与内容摘要，集群标识和抽查表计数相同，含当时的 2 次合成运行和 4 条消息。未移除冻结卷。最终 Compose 直接绑定该 G 盘目录，没有宿主数据库端口。
- [app.mjs](../backend/app.mjs) 与 [ingest.mjs](../backend/ingest.mjs) 隔离网络、凭据、Cookie、收件箱和索引。独立 ES 读别名验证空索引可读。原拍品与文档受保护，Python CLI 只管理自己的候选。日常无新业务发布、撤回或清理，离线入口健康，按需运行。保留原临时索引和回退点。日后若已有新写入，回切前必须先对账和保护数据。

## 测试及独立复核

- `./backend/verify.ps1 -NodeReplay -Docling -Live` 末轮通过。样式和契约检查通过，18 个 Zod 契约和 70 个样本，M1 41、QA 85、调度 32、表单 13、API 45、入库 51，共 267 项 Python 用例。回放 HTTP 13 步、运行流 13 条、会话流 14 条、续传各 7 条。两项真实 Docling 桥检查通过，5174 浏览器验证图录、刷新与恢复。隔离 `node backend/acceptance/recovery.mjs --restart` 通过，候选 2 项、过期 409、草稿不变、确认 202、重复 200 且同一回执。未在日常写测试预约。
- 日常实测 `./backend/daily-cutover.ps1 -SwitchDaily`、`./backend/acceptance/trace-daily.ps1` 和离线 health。3001 live、ready，5173 代理及目录 44 场，两个 Worker 在目标库持有独立进程锁。无头浏览器图录 2608 返回四尾、刷新保持、两流各 7 条且续读各 6 条，提货返回版本和文档引用，失效 Cookie 不得读取旧会话。前端构建通过。
- [observe.py](../backend/src/gard/observe.py) 首次日常接入时旧 ingestion 接口返回 207，内部拒绝 trace-create。按本机拒绝信息及 [Langfuse 接入规范](https://langfuse.com/integrations/native/opentelemetry) 改为 [OTLP/HTTP JSON](https://opentelemetry.io/docs/specs/otlp/)，API 也挂载本机追踪凭据。受控三进程验证父子、用量、失败与脱敏。真实 v2 observations 回查合成提货请求共 6 条，含 API 1、工具 2、模型 1，父子关联通过。未补送旧记录。未调整共享 Langfuse 配置。
- 独立安全评审和设计复核检查原设计、矩阵、迁移边界、持久化、追踪和回退。已收窄 Vite 文件范围，分开日常收件箱，应用停止不依赖凭据，补充目录校验、双 Worker 锁和 ES 限定读探针，并修复上述挂载和遥测。独立测试使用虚构路径在每个前端验证 14 项拒绝、3 项允许。备份脚本受控模拟成功一次、异常阻断 12 次，之后补查拍卖会表并在真实停写备份中通过。末轮回退分支增加重试并通过 PowerShell 语法检查，未在日常注入故障。若冒烟已产生访客后回退，保留失败库并准备全新空目标。TASK-039 两轮隔离演练见[历史结果](history/TASK-039/r1-01-result.md)。GitHub Actions 未由本机核验。

## 性能与开放项

[组合推荐复盘](task040-latency.md)和[脱敏数据](task040-timings.json)包含原请求、五次复测与六次独立规划实验。原 12857 ms 中规划为 12707.832 ms。五次复测两次完成、三次规划超时。关闭高推理的三次实验中两次缺少保证金绑定。保留原日常模型策略。按[矩阵](python-matrix.md)将 P2-03 重新标为部分实现，其他 81 行维持各自证据范围内已验证，没有其他状态的行。旧金标仍有一题召回不全，离线补救仍有否定题需要复核。本轮未修改排序、放宽审核、改变期限或实施性能改造。

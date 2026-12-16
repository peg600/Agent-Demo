# TASK-038 r1 · Python 首轮迁移验证

## M0 · Node 基线

2026-12-16，按 [DEC-034](decisions.md#dec-034-python-并行迁移与首轮范围) 从 `node-v1.0`（`ad124cc`）建立 `codex/python-backend`。原工作区 G:\Agent-Demo 在 main，保留未跟踪的 customer-agent-workflows.pdf。原镜像 gard-agent:task036 和 gard-agent:local 均为 `sha256:8e5504c773ce4944c77eaabc842b43db8fa306d5d073bcaaf62e94d9bbebce53`。日常 PostgreSQL 19 的 15 条迁移截至 0014。Node 版本、样本与复现命令见[手册](../backend/README.md)，全量 ID 见[迁移矩阵](python-matrix.md)。

- [白名单](../backend/baseline/manifest.json)于 UTC 03:57:22 在同一只读快照记录 1 场拍卖会、44 个拍场、56 个来源与 56 个版本的摘要，以及 54 个有效版本。影子三表和离线原文件引用均为空。两份 12 月 6 日日程快照已审核、到期且未发布，保留其状态。原种子、规则、源码迁移、评测和样本共 57 份，另核对一份本地原件。
- 离线安装锁定依赖并构建成功。在独立实例 55433 用 Drizzle 建 0014 对照库。任务调度 26/26（6.41 秒）、检查点 1/1（2.05 秒）、入库队列 6/6（20.15 秒），均用独立空库。时长为本次测试套件总耗时。原 [TASK-035](task035-validation.md) 持续样本 36/36，首答 P50/P95 为 848/2034 ms、完成 976/2485 ms，属历史实测，未重跑写入负载。
- [HTTP 与 SSE](../backend/baseline/replay/node.json) 记录 13 次请求、13 条运行事件和 14 条会话事件。202、重复 200、冲突 409、取消、身份与来源拒绝、分支顺序、无效游标及 6/7 两处续传各 7 条均复测一致。合成结果不代表真实模型或浏览器验收。

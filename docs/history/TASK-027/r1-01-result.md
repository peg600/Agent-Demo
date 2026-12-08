# 统一工作流与表单期问答验收

TASK-027 r1，待验收，2026-12-06。源码基线 6fdfb7b 及本机已有改动。架构 v28，决策 DEC-025。[前一轮结果](history/TASK-026/r1-01-result.md)

## 实现

- agent-v2 共用一份 StateGraph。服务端创建 run 时写入 standard 或 read_only。两种模式按各自的 schema 规划，执行端拒绝只读 run 恢复表单或复用其他模式的检查点。worker 只为标准模式注入 FormRuntime；表单仓储写入还要求标准模式和有效租约。Langfuse 的 agent.run 记录执行模式。
- 迁移 0009 将历史 qa-v1 回填为 agent-v2/read_only，原 runId、checkpoint_id 以及业务状态保留。历史 qa-v1 检查点由统一图按只读模式恢复；继续使用同一 advisory lock 键，维持与既有执行的互斥。
- 表单写入与问答独立。混合消息的 A 持久化等待状态时，在同一事务创建 B；B 失败后单独重试仍沿用 B 的公开 runId，只替换它自己的检查点标识。
- 相关修改集中在 agent/engine、form-engine、ports、worker，追踪适配器，conversation/form/workflow 仓储，业务表、就绪检查及配套测试。协作文档和本地升级说明已同步。

## 验证

| 场景 | 观测结果 |
| --- | --- |
| 表单期单独提问 | 原草稿继续等待；独立 run 记录为 agent-v2/read_only，返回拍场答案。 |
| 补字段并提问 | 模拟丢失 POST 回执再重发，A 的姓名和草稿版本仅更新一次，只创建一个问答 B。另在 A 持久化、B 领取前中断 SSE，B 完成后重连只收到一份完整答案。 |
| B 失败后只重试回答 | 注入 RAGFlow 503，重试沿用 B 的 runId，换新检查点，恢复后保存一条带来源的答复。A 的事件游标、草稿内容、版本、回执和唯一更新记录均与重试前一致。 |
| 旧数据与并发恢复 | 用临时 PostgreSQL 从 0000 至 0008 建库并写入旧运行，迁移 0009 后 A 仍 waiting_input/standard，B 仍 failed/read_only 且检查点标识保留，新写入 qa-v1 被拒。旧版图的执行中检查点在 LangGraph 测试中续跑通过。独立 PostgreSQL 中 3 个并发 run 的两种模式与检查点隔离测试通过。 |

全量 `pnpm check` 通过，29 个测试文件共 286 项；`pnpm format:check` 与 `git diff --check` 通过。独立 Chromium 完整回归 14/14，检查点并发集成 1/1。使用真实 API、worker、PostgreSQL，DeepSeek、RAGFlow 和重排服务采用可控替身。未消耗付费模型调用。迁移和新版应用均在隔离环境验收，本轮未切换现有常驻 Compose 运行环境。升级须协调停旧 API、排空并停旧 worker、迁移并启动同版 API 与 worker。[本地开发说明](local-development.md)

## 图稿与快路径建议

三项业务验证通过后导出并逐页检查了[三页 PDF](../output/pdf/customer-agent-workflows-v28.pdf) 和[配套 Mermaid 图](graphs.md)。第 3 页改为混合消息与 B 独立重试。上一版只读问答图归档于 TASK-026。

本轮保留既有快路径。将当前简单句式匹配函数应用于 13 个固定评测问题，命中 0 个；其中 4 个期望至少一项知识任务。该集合用于功能回归，不能用于估算线上命中率。建议无审核 FAQ 时采用一次结构化规划决定知识检索、拍场参数化 SQL 或澄清；是否保留少量导航/定义短路，取决于真实流量的命中率和首答延迟收益。这是讨论建议。

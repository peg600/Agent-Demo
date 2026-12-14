# TASK-029 r1 · 多 Agent 首次交付

2026-12-14，待验收。源码基线 `c4c3ac8`，DEC-028，[方案 v3](../MULTI_AGENT_DESIGN.md)、[架构 v31](architecture.md)与[任务](task.md)。上一轮 [TASK-028 r2](history/TASK-028/r2-01-result.md)已归档。

## 已交付

- **在线协作**　`apps/api/src/agent/` 下的 planner、form-planner、form-engine、ports、protocol、online-runtime、read-task 与 worker 接入共享规划器、程序生成的 v2 绑定和受限工具。拍场查询把有效 ID、标题、出处与覆盖范围交给规则任务。规则侧按场核对，空结果、部分覆盖、资料不足与技术故障分开处理。旧任务、旧检查点和公开 SSE 格式保持兼容。
- **证据**　`apps/api/src/tools/auctions.ts`、`knowledge.ts` 与 `adapters/ragflow.ts` 在召回前按来源审核、有效期和适用范围限定文档，返回后再核验。首批仅接受 eventId 和 sessionId 同时匹配的专场规则。仅标注拍卖会的公告可能包含个别专场例外。缺少明确金额的条款不能回答金额问题。多场结果在该规则任务内统一引用编号。
- **执行与存储**　新增 `packages/agent-runtime`，`adapters/deepseek.ts` 复用模型接口。执行组件提供角色授权、输入输出校验、取消、重试、有限循环及观察事件。本批走直接工具路径。两个 workflow 仓储、`db/schema.ts`、`readiness.ts` 及 [0011 迁移](../apps/api/drizzle/0011_runtime_and_shadow.sql)支持结构化结果、运行计数及影子表。调用预留与租约检查使用父运行锁。
- **离线入库 I1**　`packages/contracts/src/knowledge.ts` 与 `apps/ingestion` 增加来源契约、固定快照比对和事务式影子导入。保留历史审核信息，约束当前指针为空，版本仅为 shadow。在线仍读取清单。工作区命令、依赖检查、Vitest、锁文件、Dockerfile、.dockerignore 与[本地开发说明](local-development.md)同步调整。
- **样本和回归**　[拍品样本及校验](../tests/fixtures/guardian-autumn-2026/lots.json)按嘉德公开的 2026 秋拍五个书画专场各取一件，记录核验日、拍场、拍品 ID、作者、题名、详情链接及《有余图》的文本证据。样本仅用于测试。专场金额来自受控测试条款。新增 [Agent 协作测试](../apps/api/src/agent/coordination.test.ts)、调度集成与浏览器用例，更新旧图和表单断言。`evals/cases/core.json` 原佣金题使用“本场”却没有场次，触发缺范围保护。将原题保留为独立澄清测试，通用费率评测仍核验 15% 和指定来源。

## 验证结果

| 验证 | 最终结果 |
| --- | --- |
| `pnpm check`、`pnpm format:check` | 依赖、ESLint、类型检查、320 项 Vitest、2 项拍品样本校验、5 个工作区包构建及格式检查通过 |
| `pnpm eval -- --validate` | 13 条评测数据结构通过，未运行付费模型评测 |
| PostgreSQL 19 独立空库 | 0011 迁移通过。`node --test tests/integration/task-dispatch.test.mjs` 8/8，`node --test tests/integration/checkpoint-concurrency.test.mjs` 1/1。两个连接并发申请 22 次模型调用仅 16 次获准。失效租约和错误任务身份被拒绝 |
| `pnpm ingestion:shadow`、两次 `pnpm ingestion:shadow --apply` | 清单 21 份、20 个网址、86 个片段、2 份过期、19 份按旧规则可用。首次插入来源、版本、映射各 21 条，重复执行全部匹配且无新增 |
| 无头 Chromium，真实 API、两个 Worker、隔离 PostgreSQL 和受控模型、检索与重排服务 | 19/19，包含断线重连、定向重试、预约恢复及按完成顺序发布。新增专场用例核验请求白名单并过滤得分更高的无关金额。最终再跑任务调度组 5/5 |
| 打包 | 按 Dockerfile 所需目录复制到空目录，离线 frozen-lockfile 安装、`pnpm --filter @gard/api... build` 和导入 API 引擎通过。`docker compose --profile app config --quiet` 通过。Docker 引擎未运行，未构建镜像 |

## 适用边界与后续工作

1. 按“开始实施”先交付 P1、R1、I1 与 P2～P4、R2 的可执行部分。表单仍使用原有授权和确认机制。尚未接入条件预约、动态补检、独立入库队列、真实上传发布或 ES 拍品索引。现有拍品样本不会进入在线目录。
2. 暂定同一 run 受管模型 16 次、工具 24 次，每次只读任务执行最多 5 次工具。短路径、表单抽取和 TEI 不计入新额度。拍场指代遗漏由程序规则辅助识别，需用真实模型继续验证复杂问法与延迟。
3. 21 份历史来源均未标明专场范围，不能证明具体专场的金额。下阶段优先用具备适用范围的已审核条款，验证本地 RAGFlow 的文档过滤、段落范围、补检与冲突处理，再推进 I2 权限和队列。此次未调用真实 DeepSeek、RAGFlow、TEI 或 ES。
4. 仅迁移临时库，未修改日常库、线上索引或已有流程 PDF。启动新版需要先应用 0011，并同步更新 API 与 Worker，避免旧 Worker 领取 v2 计划。未提交、推送、部署或主动同步到 Work。

# TASK-030 r1 · 领域协作与离线任务

2026-12-14，待验收。基线为 `c4c3ac8` 加 [TASK-029 r1 工作区交付](history/TASK-029/r1-01-result.md)，沿用 DEC-021、022、025～028。根据用户“按后续实时推进”继续实施[设计稿 v3](../MULTI_AGENT_DESIGN.md)第 7 节的可独立验证部分。未改变模型供应商、管理权限、公开接口或部署方式。

## 变更

| 位置 | 行为 |
| --- | --- |
| `apps/api/src/agent/{planner,protocol,read-task,online-runtime,auction-graph,policy-graph}.ts`、`tools/{auctions,knowledge}.ts`、`adapters/ragflow.ts` | 两个只读子图按需调用目录、规则与上下文工具。详情只读唯一匹配的记录。规则检索限定来源，最多 5 次工具调用，其中补充不超过 2 次。核验相邻段落、范围、有效性与冲突。追踪增加领域结果和计数 |
| `agent/form-engine.ts`、`repositories/workflow{,-task}-repository.ts` | 编译条件预约，校验原始意图、任务身份和直接前驱的拍场范围。内部定位与跳过项无可见答复。服务故障阻塞预约，重试后重新判定。联系同意和版本确认保留 |
| `apps/api/src/db/{schema,ingestion-schema}.ts`、[0012](../apps/api/drizzle/0012_ingestion_and_conditions.sql)、迁移日志和快照、`apps/api/src/readiness.ts` 及测试 | 新增离线作业、条目、步骤三表，在线任务状态增加 `skipped`，就绪检查验证状态约束，无需读取离线表 |
| `apps/ingestion/src/queue*.ts`、入库包和根目录的 `package.json`、`pnpm-lock.yaml` | 固定快照的独立队列、续租、过期接管、取消、进度、失败项重试与质检报告。分段和质检使用独立 Runtime。保存片段位置与摘要，不在步骤中存原文 |
| `packages/contracts/src/{index,lots}.ts`、`apps/ingestion/src/lots*.ts`、`apps/api/src/adapters/lot-search*.ts` | 拍品身份、证据与版本契约，候选映射、增量处理、文本与可选向量检索、详情和相似查询。读前读后核对生效版本 |
| 领域子图、队列与拍品的单测，`tests/integration/{task-dispatch,ingestion-queue}.test.mjs`、`tests/e2e/task-dispatch.spec.ts`、`tests/e2e/support/{business-provider.mjs,knowledge-sources.json}` | 增加领域结果、跨场拒写、条件预约、故障重试、隔离队列和样本检索回归 |
| 设计稿、[架构 v32](architecture.md)、[本地开发](local-development.md)、[任务](task.md)及本文 | 记录实际边界与复现方法，归档 [TASK-029 任务](history/TASK-029/r1-01-task.md)及结果，未代用户验收 |

## 验证

| 命令或环境 | 结果 |
| --- | --- |
| `pnpm check`、`pnpm format:check` | 依赖、ESLint、类型、5 个工作区包构建及格式通过。Vitest 39 个文件 377/377，Node 拍品样本 2/2 |
| `pnpm eval -- --validate`、`docker compose --profile app config --quiet` | 13 条评测数据结构有效，Compose 配置有效。未跑真实模型评分或镜像构建 |
| 在独立 PostgreSQL 19 空库分别运行 `node --test tests/integration/<文件>` | `task-dispatch.test.mjs` 12/12，`checkpoint-concurrency.test.mjs` 1/1，`ingestion-queue.test.mjs` 4/4。核验错场、漏场及过期租约拒写，重试不重复创建预约，双消费者不重复完成作业 |
| 空库执行 `pnpm --filter @gard/api db:migrate`、`pnpm ingestion:queue health`、编译版 CLI 的 `enqueue`、`worker` 和 `issues` | 迁移到 0012，健康检查正常，21 项暂存、0 失败、0 待复核。重复提交返回同一作业，再次领取 0 项。快照 86 个片段生成 150 个可回查位置。异常和待复核场景使用测试数据验证 |
| `pnpm lots:sample` | 复用 2026 年秋拍 5 个书画拍场各 1 件公开样本，内存首次暂存 5 件，重复 5 件均未改变，失败 0 件 |
| `node node_modules/@playwright/test/cli.js test --project=chromium --workers=1` | 无头浏览器 22/22。真实 API、Worker 和隔离 PostgreSQL，使用受控模型、检索与重排服务。验证已答跳过、未匹配跳过、缺少证据时按用户要求打开草稿，以及历史、断线、确认与完成即交付 |
| 迁移升级验证及 `tests/e2e/setup.spec.ts` | 补充就绪检查后，在空库顺序执行迁移，0011 时业务库可连接、`databaseSchema=missing`，0012 时转为 `ok`。无头启动回归 2/2 |

## 差异与后续

1. P3、P4 和 P5 当前按固定依赖执行。条件仅支持明确的“查不到规定再预约”。其他条件交给澄清，未实现跨轮候选恢复和动态追加任务。自然语言意图识别仍需更多真实问法评测。
2. 本地历史清单 21 份来源均未标明专场范围。当前不会拿通用条款推断专场金额。下一步应先用已审核且标明范围的条款验证真实 RAGFlow 的过滤、补检和引用，再验证真实模型的规划、成本与时延。
3. I2～I5 目前验证固定快照、独立队列和候选适配器。`needs_review` 仅记录待复核项。管理端身份与审核职责、任意 PDF/Word 解析、OCR、真实 ES、发布与撤回、联合压测尚未完成。拍品尚未对在线客服开放。
4. Docker Linux 引擎未运行，数据库验证采用回环临时实例。未连接真实 DeepSeek、RAGFlow、TEI 或 ES。未改日常库、线上索引和已有流程 PDF，未部署、提交、推送或同步到 Work。启用前需按升级说明将目标库迁到 0012 并统一 API 和 Worker 版本。

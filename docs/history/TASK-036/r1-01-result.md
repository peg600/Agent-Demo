# TASK-036 r1 · 提交推送与本机日常库升级

2026-12-14，待验收。依据[任务](task.md)和 [DEC-033](decisions.md#dec-033-推送与本机日常库升级)执行。[TASK-035 任务](history/TASK-035/r1-01-task.md)和[结果](history/TASK-035/r1-01-result.md)按 `5a6cc25` 原样归档，保留待验收状态。

## 版本交付

- 从 `6c19484` 提交 107 个文件。依次为 `3f605a4` 迁移与契约、`7772f67` 文档及拍品入库、`e12f068` 在线客服、`c69f911` 测试与评估、`5a6cc25` 设计和验收证据。沿用仓库最近提交的作者信息，未更改 Git 配置。
- `git push origin HEAD:refs/heads/main` 将上述 5 笔和此前本地 11 笔一并从 `c4c3ac8` 快进到 `5a6cc25`，以 `git ls-remote` 核对。后续提交仅更新 README、架构、决策、本机手册、矩阵、历史验证时点、任务和结果。未跟踪 PDF 保留在原处。备份、凭据和本地原始数据未提交。
- 重跑 `pnpm check` 通过依赖、静态检查、构建、49 个测试文件 500 项及 4 项样本测试。`pnpm format:check`、`pnpm eval -- --validate` 的 13 项结构检查和 `git diff --check` 通过。真实模型和端到端测试沿用 [H35](task035-validation.md)，本次未重跑。

## H36 日常环境实测

1. 检查本机 `gard-local` 配置、服务及 PostgreSQL。原迁移 14 条，最新 0013，旧入库队列为空，15 条历史运行均已完成。为原镜像保留 `gard-agent:before-task036`（`d4dbf78289dd`）。从 `5a6cc25` 构建 `gard-agent:task036`（`8e5504c773ce`），与工作区核对 SQL 摘要。新版临时 Worker 已在升级前只读核查原资料。
2. `pg_dump --schema-only` 及 `pg_dump --format=custom` 直接写入 Git 忽略的 `G:\Agent-Demo\backups`。文件分别为 `gard_agent_schema_0013_1797242770183.sql` 和 `gard_agent_pre036_1797242770183.dump`。核对 SHA-256、27 张表的结构和归档条目，`pg_restore --list`、`pg_restore --exit-on-error --file=/dev/null` 通过。未将真实数据还原到其他库。
3. 停 API、复核空队列、停两个 Worker，确认退出码和备份后无变化。用固定新镜像执行 `docker compose --profile app run --rm -T --no-deps --pull never app-init`（临时覆盖镜像并关闭构建）。迁移增加到 15 条，最新 [0014](../apps/api/drizzle/0014_ingestion_feedback.sql) 的校验和匹配，检查点初始化成功。核对动作表、修订列、两条外键与拍品步骤约束。
4. 备份前后、停服后及迁移后对 26 张原业务和检查点表逐表统计行数及行内容摘要，按原列比较，结果一致。包括 36 条消息、15 条运行、1 条预约、44 个拍场、71 个检查点，以及发布指针表与版本表各 56 条。未重建索引，未新增知识、拍品或测试会话。
5. 首次切换时两个新版 Worker 检索正常，API 首次宿主机探测报 `fetch failed`。确认无新写入后自动恢复旧应用，存活与就绪均为 200，数据库保留 0014。独立回环端口两次检查新版 API 均通过。改用独立连接及有限重试后再次切换应用，首次探测即通过，未重复执行迁移。首次连接失败的具体原因未证实。
6. `gard-agent:local` 指向 `task036`。API 和两个 Worker 镜像一致，复核时重启数均为 0。两个 Worker 分别按版本从 ES 读回 5 个专场的全部 35 件拍品，定位《有余图》图录 2608，核对 19 份生效文档共 84 个片段。各自通过 RAGFlow 召回并核验 10 个片段。API 的 `/health/live`、`/health/ready` 正常，3001 直连与 5173 代理均就绪，`/api/auction-sessions?pageSize=1` 返回 44 个正式拍场。

## 范围与限制

[需求矩阵](requirements-matrix.md)补充 P1-03、P9-04、I1-03、I2-03、I6-01 的 H36 证据，原 82 项列明场景状态不变，开放项为 0。未改变业务逻辑。恢复验证仅覆盖空队列应用回切，未在日常环境模拟带在途任务的回退或数据库覆盖恢复。离线入库进程保持按需启动，未更改发布状态。未部署到外部环境，未同步到 Work。

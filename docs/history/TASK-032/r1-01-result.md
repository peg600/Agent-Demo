# TASK-032 r1 · 多 Agent 剩余功能与本地启用

2026-12-14，待验收。已按[任务](task.md)和 [DEC-030](decisions.md#dec-030-查询澄清与预约并存)完成六项交付，升级本机 `gard-local`。在 [本机客服](http://127.0.0.1:5173/) 点击“开始咨询”，可试问“查一下齐白石《有余图》的拍品详情”。[本机操作与回退说明](local-development.md#task-032-版本发布与在线检索)包含启动、入库、审批、发布和撤回命令。

## 本轮变更

- **项目结构**　保留 [pnpm 工作区](../pnpm-workspace.yaml) 平级的 `apps/*` 和 `packages/*`。前者是 Vue、Fastify/Worker 与离线入库三个应用，后者是契约和运行组件。更新[方案 v3.2](../MULTI_AGENT_DESIGN.md)、[架构 v34](architecture.md)、[决策](decisions.md)、任务和启动手册。上轮[任务](history/TASK-031/r1-01-task.md)及[结果](history/TASK-031/r1-01-result.md)原样归档，保留待验收状态。
- **查询和预约**　[契约](../packages/contracts/src/workflows.ts)、[路由](../apps/api/src/routes/conversations.ts)、[候选与证据校验](../apps/api/src/repositories/query-choices.ts)、会话和运行仓储新增澄清列表与点选。候选绑定访客、会话、原运行、任务、版本及随机 ID，30 分钟过期。选择有效时按新期限恢复原查询和必要的只读后继，旧租约失效，保留独立答案。前端 `ChatView.vue`、`ClarificationCard.vue`、`AnswerContent.vue`、`useConversations.ts`、`useWorkflow.ts`、`answerLinks.ts` 处理刷新恢复、点选、独立插问、官网与专场链接。只有序号时提示点选。预约草稿、联系同意和最终确认相互独立。
- **协调和时延**　[规划器](../apps/api/src/agent/planner.ts)、规则和拍卖子图、协议、在线 Runtime、Worker 与 [任务仓储](../apps/api/src/repositories/workflow-task-repository.ts) 支持按需补拍场依赖，父运行锁内校验租约、期限、重复、循环与上限。明确的少数问法直接抽取筛选条件并校验，通用规划保留 high 和 15 秒答复期限。增加预约意图与历史价格边界示例。
- **文件与版本**　[迁移 0013](../apps/api/drizzle/0013_choices_and_releases.sql)、Drizzle 元数据、`db/schema.ts`、`db/ingestion-schema.ts` 和 `readiness.ts` 覆盖候选版本、文件作业、发布版本与生效指针。离线 `queue-store.ts`、`queue-worker.ts`、[文件 Worker](../apps/ingestion/src/file-worker.ts)、`document-index.ts`、`release.ts` 和 [版本仓储](../apps/ingestion/src/releases.ts) 完成入队、解析、质量检查、重试、批准、发布、撤回与清理。PDF 文字层和 DOCX 经禁网 Docling 容器，RAGFlow 接收外部切片。来源、位置、内容和有效期均需核验。
- **在线读取**　[生效证据](../apps/api/src/adapters/knowledge-releases.ts)、`ragflow.ts`、`reviewed-faq.ts`、`model-history.ts` 和工作流仓储在数据库模式仅接受已审核且当前有效的版本。新交付和累计预览再核对，已撤回版本不能靠旧任务、相邻段落、历史模型输入或旧索引重新生效。已交付历史保留。
- **拍品**　[批量命令](../apps/ingestion/src/lot-cli.ts)、`lot-local.ts`、`lot-input.ts` 支持 UTF-8 CSV、JSON、公开样本及逐行校验。复用 RAGFlow 的 es01 与 TEI，用独立索引和只读别名。[在线客户端](../apps/api/src/adapters/lot-client.ts)、`lot-search.ts`、`lot-schemas.ts`、[业务子图](../apps/api/src/agent/lot-graph.ts)、引擎及只读任务处理提供列表、详情、推荐与相似检索。按拍场和图录号核验归属，不从图录推测价格。
- **启用配置**　根 `package.json`、`.env.example`、`compose.yaml` 和 [ES 只读账号脚本](../infra/app/setup-lot-reader.mjs) 增加入库命令和服务开关。仅在本机根 `.env` 启用数据库发布清单和拍品检索。创建 ES 服务角色 `gard_lots_search` 和账号 `gard_lots_reader`，仅可读取 `auction_lots_read`。本机凭证在 Git 忽略的 `.local/lot-reader.env`。没有增加管理后台登录或人员权限功能。

## 本机升级与保护措施

自动审批最初阻止复制可能含会话及联系信息的完整备份，也阻止了会短暂停服、变更日常库且原步骤缺少完整恢复的升级。用户随后分别明确授权。按限定路径备份，增加迁移前后核对、恢复旧应用分支、重启与就绪检查后执行。

1. 先在隔离库演练从 0008 升到 0013。合成的旧版已完成运行仍保留，迁移后为只读模式。日常库无旧版 qa-v1 运行，停 API 前后均无排队、运行中或等待输入的任务。
2. 旧镜像保留为 `gard-agent:before-task032`。结构和完整归档仅在 `G:\Agent-Demo\backups`。结构文件为 `gard_agent_schema_0008_1797218060669.sql`，完整文件为 `gard_agent_pre032_1797218500978.dump`。已检查 Git 忽略、17 张表的归档目录、落盘一致性、SHA-256 和 `pg_restore --file=/dev/null` 全流读取。未将真实备份还原到其他数据库。
3. `docker build --tag gard-agent:task032 .` 后按顺序停 API 和两个 Worker，切换镜像并运行 `docker compose --profile app run --rm --no-deps --pull never app-init`。迁移 9 条变为 14 条，消息 36、运行 15、预约 1、正式拍场 44 前后一致。检查点初始化成功。
4. 日常库显式执行 `release.js bootstrap`，核对 21 份知识映射、86 个片段。19 份生效共 84 片段，2 份已过期未发布。仅对 5 件公开书画样本执行 `lot-cli.js stage sample`、审核和发布。未发布合成条款或试验金额。
5. 通过 Compose 重建 API 和两个 Worker。三者镜像摘要一致，复核时重启数均为 0。就绪接口及 Vite 代理均为 ready。两个 Worker 各定位到图录 2608，各召回 10 个规则片段。另在新版容器内用真实 DeepSeek 规划并执行拍品详情查询，2.923 秒返回一件对应作品、一个专场及原始链接。此验证未写入聊天消息或提交预约。
6. 后台启动本机 Vite。无头浏览器空访客首次访问按预期先看到“开始咨询”，首次分页请求返回 401。按真实入口建立匿名访客后，桌面和 375 像素宽度的输入框可见，无横向溢出。复核日常消息和预约数量不变，临时测试库数量为 0。

## 验证证据

| 项目 | 执行方式与结果 |
| --- | --- |
| 静态检查、构建与单元测试 | `pnpm check` 通过，Vitest 442 项、样本测试 2 项。前端 47 项包含在 Vitest 中。`pnpm format:check`、`docker compose --profile app config --quiet` 通过 |
| 数据库回归 | 独立空库分别执行 `node --test tests/integration/task-dispatch.test.mjs` 16/16、`ingestion-queue.test.mjs` 4/4、`checkpoint-concurrency.test.mjs` 1/1。覆盖动态补依赖、竞争点选、旧租约失效、过期和跨访客、撤回后新预览过滤、接管和重试。预约竞争用例改用自有种子，单独和整组均通过 |
| 浏览器 | 隔离 PostgreSQL、两个 Worker、受控模型和检索，`playwright test --project=chromium --workers=1` 24/24。含 [澄清与预约](../tests/e2e/clarification.spec.ts) 的同次请求、跨轮插问、刷新、点选、草稿保留与独立确认 |
| 真实文件与发布 | 打开 `GARD_LIVE_RELEASES`，`tests/integration/release-live.test.mjs` 2/2。原映射核验、Docling 和 RAGFlow 实际读写、相邻切片校验、发布替换、撤回、幂等及清理 |
| 真实拍品 | 打开 `GARD_LIVE_LOT_RELEASES`，`tests/integration/lot-live.test.mjs` 对应测试 1/1。隔离 ES 导入与重复导入、详情和 4 件相似作品、替换前旧版可见、发布后旧版失效、撤回与重复清理 |
| 联合负载 | `GARD_LIVE_JOINT=1` 的 `joint-load.test.mjs` 1/1。单客户端两条合成问题，RAGFlow 检索及 TEI 重排基线 30/30，P50 51.9 ms、P95 67.6 ms。并行拍品写入与版本操作时 138/138，P50 51.5 ms、P95 67.9 ms |
| 离线评估 | `pnpm eval -- --validate` 的 13 项结构通过。真实 `pnpm eval` 首轮 10/13，预约填表意愿和历史行情被错误分流。修正规划提示后 13/13 |
| 真实问答 | `GARD_LIVE_AGENT=1` 与 `GARD_LIVE_DOCLING=1` 下串行执行 `agent-live.test.mjs`、`docling-live.test.mjs` 2/2。与 [TASK-031](history/TASK-031/r1-01-result.md) 同类用例对照，专场列表加代领材料从 10.040 秒到 4.086 秒，5 场、3 条引用。具名专场规则从 13.157 秒到 3.286 秒，1 场、2 条引用，金额为隔离测试合成数据 |

真实服务测试需显式开启。关闭开关时的 7 项跳过只验证默认保护，未计入通过数。命令与准备条件见[本机开发手册](local-development.md#task-032-版本发布与在线检索)。

## 交付边界

- 本次可用的是 5 件公开样本，未批量发布整场图录。现有须知缺可核验的真实专场金额。未覆盖的条款只能提示资料不足。文件当前支持 PDF 文字层和 DOCX，未验证扫描件 OCR 或旧版二进制 DOC。
- 缺少拍场范围可动态补定位任务，通用任意依赖仍是设计目标。文件 Worker 由命令启动，处理至无可领取任务退出。若外部服务创建资源后完全丢失回执，仍需人工确认孤立数据集。
- 联合负载是小样本检索与重排验证。真实问答是单次耗时，无法据此保证端到端 P95、费用或大规模容量。升级恢复分支未在日常环境故意触发，镜像回退也不会撤销数据库迁移。
- 后台与无头方式执行，未操作用户前台。未提交、推送、外部部署或同步到 Work。

# TASK-031 r1 · 本地真实服务联调

2026-12-14，待验收。根据[任务](task.md)及 [DEC-029](decisions.md#dec-029-联调选型与学习边界)从 TASK-030 工作区继续。真实模型和服务已连通。两条路径都得到过正确答案，15 秒内稳定完成仍有风险。

## 本轮变更

- [设计稿 v3.1](../MULTI_AGENT_DESIGN.md)、[架构 v33](architecture.md)、[决策](decisions.md)、[本机复现步骤](local-development.md#task-031-本机联调)、本轮任务和结果已更新。上一轮任务和结果原样归档到 [TASK-030](history/TASK-030/r1-01-result.md)。后台身份认证和人员权限划分移出本轮范围。
- `apps/ingestion/docling/{Dockerfile,parse.py}` 提供离线解析镜像。`apps/ingestion/src/ragflow-stage.ts` 和同目录 `ragflow-stage.test.ts` 负责位置与质检、隔离写入、逐片读回核对、取消和清理。只对新建的临时数据集操作。
- `tests/integration/` 新增 `docling-fixtures.py`、`docling-live.test.mjs`、`lot-live.test.mjs`、`live-agent.mjs` 和 `agent-live.test.mjs`。各项均需显式开启。模型联调使用合成问题，Fastify 进程内请求和真实 Worker，独立建库、迁移、初始化检查点、同步 1 个拍卖会和 44 个拍场。检查最终助手历史、任务与引用，记录运行耗时和各阶段事件时间。联调禁用 Langfuse 导出。
- `apps/api/src/tools/knowledge.ts` 与 `apps/api/src/agent/policy-graph.test.ts` 调整可选原句编排。测试先复现仅余 3 秒仍发起编排调用，修正后验证跳过调用、保留代领材料和引用、复核来源。未改总时限、模型和思考档位。
- `apps/api/src/agent/planner.ts` 与 `apps/api/src/agent/coordination.test.ts` 在规划提示中补足按专场名称定位、内部任务可见性和规则依赖示例。实测原校验在专场名与竞买保证金之间有中文或英文逗号、且规划器删去对象时可能漏掉范围要求。两个回归用例均在修正前失败、修正后通过。缺少范围依赖时重试或澄清，单独的通用问题仍可独立回答。

## 现场与技术差异

Docker 已运行，原 `ragflow-cpu` 退出，执行 `docker compose start ragflow-cpu` 后健康检查通过。原业务库仅 9 条迁移记录，缺少 `workflow_tasks` 和入库表。未在日常 API 或两台 Worker 上混跑新旧代码。测试使用单独的 PostgreSQL 临时库，迁移到 0012。

本机 RAGFlow v1.0.0 未配置 `DOCLING_SERVER_URL`。该版 [PDF 解析实现](https://github.com/infiniflow/ragflow/blob/v1.0.0/internal/parser/parser/pdf_parser_docling.go#L46-L98) 依赖外部 Docling 服务，[DOCX 解析实现](https://github.com/infiniflow/ragflow/blob/v1.0.0/internal/parser/parser/docx_parser.go#L23-L68) 走另一条解析路径。保留现有数据集的解析配置。在 Docker 内用 [Docling](https://docling-project.github.io/docling/getting_started/installation/) 组件预解析两种文件，通过 RAGFlow 的[外部切片接口](https://github.com/infiniflow/ragflow/blob/v1.0.0/docs/references/http_api_reference.md#L1774-L1816)写入，交给既有模型向量化。没有绕过 Windows 应用控制加载被阻止的原生组件。

`docker build --tag gard-docling:031 apps/ingestion/docling` 构建成功。保留本地镜像。容器非 root、禁网、只读根文件系统，无宿主机文件挂载。使用 `docling-parse 7.29.1` 提取 PDF 文字层，`docling-slim 2.158.0` 解析 DOCX。扫描图片 OCR、旧版二进制 DOC、复杂图录和大文件均未验证。联调入口限制文件为 8 MiB，最多 100 个块。

## 验证证据

详细命令见[本机联调](local-development.md#task-031-本机联调)。

| 验证 | 观察 |
| --- | --- |
| `pnpm check`、`pnpm format:check` | 依赖、ESLint、类型、构建与格式通过。Vitest 40 文件 401/401，拍品样本 2/2。Docling 暂存单测 21 项包含失败和清理 |
| `pnpm eval -- --validate`、`docker compose --profile app config --quiet` | 13 条评测样例结构有效，Compose 配置通过。未执行全量真实模型评分。未开启联调开关时，3 个联调测试均跳过 |
| `lot-live.test.mjs` | ES 8.11.3 和 TEI 1.10.1，Qwen3-Embedding-0.6B，1024 维。5 个书画专场各 1 件公开样本，首次写入 5 件，重跑 5 件未变化。共 5 次拍品嵌入、2 次查询嵌入。核验《有余图》图录号 2608、详情、全文、混合检索、专场过滤和 4 条相似结果。测试清单模拟撤回后查不到撤回项 |
| `docling-live.test.mjs` 的文件与检索部分 | 合成 PDF 的 2 页与 DOCX 段落、标题、表头和表格内容可读。空白 PDF 被拦截。临时数据集写入后，两个专场都命中各自内容和位置。未生效、无范围和模拟撤回场景均验证不可误用，另一场不受影响 |
| 原有知识与重排 | 两个原有数据集共 21 份文档。委托代领问题实际检索和重排各处理 8 个片段，来源有效性复核通过。历史清单未提供具体专场适用范围 |

## 真实问答与波动

使用开发环境 DeepSeek 账户，产生实际模型用量。以下时间从发送测试消息到脚本观察到运行终态，包含轮询，未测浏览器首屏或 P95。

- 通用问答核验 2026 秋拍北京 5 个书画专场的全部 ID、名称，及一般委托他人代领的提货授权书和代理人证件。早期有规划超时、目录成功后规则超时。另有一次答复完成但测试错把“代领”当作原文必含词，已改为同时检查原文和答复中的两项材料。修改原句编排后有 7.802 秒和 10.687 秒两次通过，后者计划在 8.733 秒形成。
- 合成专场问答在临时清单上使用两个不同保证金条款，仅提问“中国当代书画”。曾在 6.054 秒、9.428 秒内完成，命中指定专场与切片且不含另一场金额。也出现两次模型调用后规划超时，以及在 14.486 秒时只生成澄清任务，均未调用检索工具。后者虽然运行状态为 completed，但业务断言失败，未计为通过。单独诊断能得到符合结构的两项计划，未能证明每次失败都由同一原因引起。

最终构建再次串行执行 `agent-live.test.mjs` 与 `docling-live.test.mjs`，两项均通过。

| 场景 | 计划就绪 | 观察到终态 | 受管调用 | 核对结果 |
| --- | --- | --- | --- | --- |
| 专场列表和通用代领 | 9.314 秒 | 10.040 秒 | 模型 2，工具 3 | 5 个专场，规则引用 3 条。两个任务都已回答 |
| 专场定位后查规则 | 12.707 秒 | 13.157 秒 | 模型 1，工具 4 | 定位 1 个专场，规则引用 2 条。命中预期切片，未混入另一场金额 |

最终复测的主要耗时在规划阶段。上表样本量不足以证明延迟稳定。保留已有 15 秒限制，建议后续分别统计首次规划成功率、重试、首个有效答案和整轮耗时，再评估是否调整规划策略。

清理后 `docker compose ps` 显示 RAGFlow、es01、TEI、重排和 PostgreSQL 均健康。按测试前缀只读核对，临时数据库、RAGFlow 数据集和 ES 索引均为 0，原有数据集分别仍有 5 和 16 份文档。

## 边界与后续

1. 历史知识缺少可核对的真实专场规则，联调金额完全合成，不能用于业务答复。暂存、范围限制和模拟撤回仅对本次测试清单生效。下一步将文件接入离线作业并验证真实资料和版本切换。正式发布、撤回、拍品在线问答和共享 ES 容量压测尚未完成。
2. 已有预约仍按原草稿流程处理。普通澄清与在填预约并存时，建议候选按钮跟随相应问题，选择后仅恢复对应查询，草稿原样保留。尚未确认或实现新前端交互。本轮未重跑浏览器端到端测试。
3. 未升级日常业务库、替换日常服务、切换正式别名或发布资料，未提交、推送或同步到 Work。日常环境要运行新流程仍需迁移至 0012 并配套使用相同版本的 API 和 Worker。

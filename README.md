# Agent-Demo
An AI Customer Support Agent Demo

> **实验分支**　[Supervisor A/B 复盘与简历示例](docs/task041-supervisor-ab.md) · [实验预案](docs/task041-protocol.md) · [结果与局限](docs/result.md)。默认仍使用 Python 原规划器。

> **Python 日常版本**　[打开客服](http://127.0.0.1:5173/chat) · [启停与恢复](backend/README.md) · [82 项对照表](docs/python-matrix.md) · [日常迁移结果](docs/history/TASK-040/r1-01-result.md) · [组合推荐耗时](docs/task040-latency.md)。本机 5173 / 3001 使用 Python，5174 / 3002 用于隔离验证。以下原说明与说明书按 Node.js 基线保留，日常操作以 Python 手册为准。

**多 Agent 项目说明书**　[阅读 PDF](output/pdf/project-handbook.pdf) · [打开网页版](docs/project-handbook.html)

从齐白石《有余图》的一次咨询了解整体架构、在线客服、离线入库、技术取舍和验收标准。网页版可在本地浏览器中直接打开。

嘉德智能客服 Agent 的 Windows 本地演示项目，目标包括参拍须知问答、拍场查询推荐、对话表单、多问题拆解及中断恢复。本机可加载嘉德官网资料与真实拍场目录，咨询受理记录保存在本地业务库。

技术基线为 TypeScript、Node.js、Fastify、LangGraph、RAGFlow、PostgreSQL、Langfuse、Docker。Agent 通过 OpenAI Node SDK 调用 DeepSeek Responses API 取得结构化输出。项目包含拍卖目录、匿名会话、知识问答、运行状态和引用，以及咨询预约、明确确认和中断恢复。隔离 PostgreSQL 与浏览器的业务验收见 [拍场与预约验收](docs/history/TASK-020/r1-01-result.md)，模型和检索配置见 [本地启动手册](docs/local-development.md)。

[Python 迁移计划](PYTHON_MIGRATION_PLAN.md) 说明基线保留、隔离验证和各阶段验收。Node.js 回退版本在 main 与 node-v1.0 保留。

## 多 Agent 阅读入口

[设计稿](MULTI_AGENT_DESIGN.md) 说明目标，[实际架构](docs/architecture.md) 说明代码当前如何运行。[需求矩阵](docs/requirements-matrix.md) 逐项列出实现入口、证据与差距。离线入库使用独立的文档和拍品图。可信模板直接校验，异常内容可触发模型选工具、局部补救和候选检索复测。发布仍需单独审核。本机 `gard-local` 已升级至 0014。参见[日常环境与恢复边界](docs/local-development.md#task-036-日常升级)。

建议从 [《荷塘双凫》如何入库、检索和关联专场规则](docs/code-tour.md) 开始，跟随一次查询阅读 Supervisor、拍卖和规则 Agent、工具与数据存储。[TASK-033](docs/history/TASK-033/r1-01-result.md) 记录了本机发布的 35 件秋拍书画样本，5 个专场各 7 件。[拍品增量清单](tests/fixtures/guardian-autumn-2026/painting-30.json) 仅包含识别信息、官网链接与内容摘要。

## 开发入口

- [前后端开发环境](docs/development-toolchain.md)：依赖、启动、构建、检查和测试命令。
- [拍卖会与拍场模块](docs/auction-catalog.md)：嘉德真实目录同步、筛选、推荐与拍后咨询。
- [会话与历史消息](docs/conversations.md)：匿名身份、会话列表、消息保存和分页历史，入口 `/chat`。
- [知识问答与Agent工作流](docs/knowledge-workflow.md)：模型/知识库配置、检查点初始化、任务执行、SSE与来源展示。
- [架构与接口](docs/architecture.md)：服务分工、工作流、数据一致性和恢复方案。
- [本地启动手册](docs/local-development.md)：Docker、端口、密钥、RAGFlow 和 Langfuse 准备步骤。
- [Docker 配置与 G 盘数据](docs/docker-local.md)：统一 Compose 入口、端口、绑定目录和启动命令。
- [分阶段实施与验收](docs/implementation-plan.md)：从环境到完整演示的任务和验证标准。
- [官方资料](docs/sources.md)：固定版本及关键机制依据。

日常环境的 PostgreSQL、RAGFlow、API 和两个 Worker 运行在 Docker Desktop，Vue 前端由宿主机 Vite 提供。[本机启动步骤](docs/local-development.md#task-032-版本发布与在线检索)说明了已启用环境的重启方式。根 `compose.yaml` 管理启动配置，RAGFlow 的 TEI 向量服务在本机 NVIDIA GPU 上运行 Qwen3-Embedding-0.6B。运行数据和首次自动下载的权重缓存绑定到项目 `data/`，该目录由 Git 忽略。[本地向量模型配置](docs/local-development.md#ragflow-本地向量模型)

如需在宿主机热更新前后端，先确认 Docker 版 API 与 Worker 已停止，再在项目根目录执行 `pnpm dev`，访问 `http://127.0.0.1:5173/setup` 检查连接。浏览器打开 `http://localhost:5173/` 或 `http://127.0.0.1:5173/` 即可开始咨询。聊天使用的拍场目录来自业务 PostgreSQL。首次运行 `pnpm db:migrate` 和 `pnpm db:sync-guardian` 即可导入嘉德 2026 秋拍两个阶段的 44 个专场。实际验证结果见 [真实目录验收](docs/history/TASK-020/r1-01-result.md)。

## 项目目录

API 和 worker 支持独立运行。使用 `docker compose --profile app up -d --build --scale worker=2 api worker` 可启动一个 API 和两个 worker。部署配置与独立压测步骤见[本地 Docker 配置](docs/docker-local.md#启动-api-和多个-worker)。

| 路径 | 用途 |
| --- | --- |
| `apps/web/` | 客服对话页面 |
| `apps/api/` | 服务端接口、Supervisor、拍卖与规则 Agent、预约及 Worker |
| `apps/ingestion/` | Docling 文件队列、RAGFlow 知识和 ES 拍品发布命令 |
| `packages/agent-runtime/` | 工具定义、调用约束、执行预算和取消 |
| `packages/contracts/` | 前后端和入库应用共用的数据契约 |
| `apps/api/src/db/` | 业务表定义和数据库访问代码 |
| `apps/api/drizzle/` | 拍卖目录及会话消息的数据库迁移 |
| `knowledge/` | 可公开的演示须知和知识库素材 |
| `infra/` | 本地依赖服务的配置 |
| `docs/` | 架构、决策、当前任务和实施结果 |

## 本地开发

演示使用官网公开目录和脱敏或合成的咨询用例。可复用的配置、表结构、迁移和示例资料随代码管理。开发机上的密钥放在本地环境变量或 `.env` 文件，容器数据和数据库备份保存在版本控制之外。

项目决策见 [决策记录](docs/decisions.md)，整体进度见 [需求矩阵](docs/requirements-matrix.md)，单轮范围和证据见 [当前任务](docs/task.md) 和 [实施结果](docs/result.md)。

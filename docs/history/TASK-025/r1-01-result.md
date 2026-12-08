# 本地 Langfuse 部署与真实追踪

TASK-025 r1，2026-12-06，基线 6fdfb7b，架构 v27，决策 DEC-024。[前一轮结果](history/TASK-024/r1-01-result.md)

## 部署与配置

本地独立 Compose 项目 `gard-langfuse` 运行 Langfuse 4.86.0，包含 Web、Langfuse worker、PostgreSQL、ClickHouse、Redis、MinIO。控制台地址为 http://127.0.0.1:3000 。通过 headless initialization 创建组织 Gard Local、项目 Gard Customer Agent（ID 为 `gard-customer-agent`）及管理员。健康接口返回 200，使用项目凭据可查询到该项目。

初始化凭据保存在 `infra/langfuse/.env`，应用使用根 `.env` 中的项目凭据和开关。二者均由 Git 忽略。重新构建客服镜像并启动 API 及两个并发度为 2 的业务 worker。启动与登录方式见[本地开发手册](local-development.md)。

## 代码与验证

在 `apps/api/src/adapters/tracing.ts` 和 `apps/api/src/routes/conversations.ts` 增加消息受理追踪。API 检查会话归属后创建 `api.message` 并记录受理结果中的 runId。异步 worker 另建 `agent.run`，两条 trace 共享会话 ID 并可按 runId 核对。模型和工具记录为 worker 的子观测。追踪记录运行元数据，省略访客消息正文、联系方式和模型原始输入输出。

扩展 `apps/api/src/adapters/tracing.test.ts`，验证鉴权、重复请求及导出内容。全量 `pnpm check` 和 `pnpm format:check` 通过。同步了架构、决策、观测及本地开发手册。

## 真实客服验收

在 5173 客服页面使用新匿名会话，只发送一次查询，询问截至 2026-12-04 已结束的瓷器专场。页面在约 3.20 秒显示「宸赏——明清御瓷珍玩」和「瓷器、紫砂及古董珍玩集萃（瓷器）」。该提问走真实 DeepSeek 与业务拍场查询。

| 本地观测 | 验收数据 |
| --- | --- |
| 会话与业务 run | 会话 `dc3ea7eb-5994-43a6-8eb7-562a93af5fbc`，run `4639892d-58f4-4c2d-95ee-e6b886080bcc` |
| API | `api.message` trace `d4929593ab84ffb6eadaed2bbeabdbff`，根节点元数据含上述 runId |
| 业务 worker | `agent.run` trace `c1fbac606b82b15d05aeb35f1d80bee7`，根节点元数据含相同 runId |
| 模型子调用 | `model.customer_plan_v2`，GENERATION，`deepseek-flash`，耗时 2.299 秒，输入 1765、输出 224 tokens |
| 工具子调用 | `tool.auction`，TOOL，耗时 27 毫秒 |

本机 4.86.0 使用 events_only 模式，程序化核验使用 `GET /api/public/v2/observations`。按会话查询，并比对两个子观测的 parentObservationId 均指向同一个 `agent.run`。

浏览器实际登录本地控制台，打开[这次工作流的调用树](http://127.0.0.1:3000/project/gard-customer-agent/traces/c1fbac606b82b15d05aeb35f1d80bee7)，确认页面同时显示上述根节点、模型和工具子节点。[同次消息的 API 记录](http://127.0.0.1:3000/project/gard-customer-agent/traces/d4929593ab84ffb6eadaed2bbeabdbff)。本机截图保存在 `.local/task025/trace-console.png`。本次实测覆盖拍场查询路径。

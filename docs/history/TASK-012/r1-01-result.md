# 演示档期与启动验收结果

TASK-012 r1，待验收，2026-12-05。基线为提交 `69c690c` 和既有 TASK-011 r1 工作区修改。上一轮交接保存在 `history/TASK-011/r1-01-*`。

## 实际修改

- `apps/api/src/db/seeds/catalog.ts` 与 `seed.ts` 在执行 `pnpm db:seed` 时以北京时间的自然日安排演示目录。北京有当天进行中的拍场和次日可预约的书画场，上海样本在七天后，另保留历史场。沿用三个拍卖会和十二个拍场 ID，保留原演示标识与 upsert 保护。同一北京时间日期重复播种时档期相同。
- `apps/api/src/readiness.ts`、`app.ts` 与共享契约新增 `GET /health/ready`。检查业务 PostgreSQL、关键表与字段、检查点 PostgreSQL 及所需表、会话配置和模型配置。全部通过返回 200，失败返回 503 与离散检查状态。使用独立有超时的探测连接，响应只包含检查状态。模型检查限于本地配置，RAGFlow 和 Langfuse 不阻塞就绪。原 `/health/live` 独立反映进程存活。
- `playwright.config.ts`、`tests/e2e/chat-business.spec.ts` 与测试支持文件增加可重复的业务验收。测试只接受本机未使用的 `gard_e2e_` 数据库，初始化迁移与检查点并播种，使用受控的本机 HTTP 模型和检索端点。默认浏览器冒烟使用占位数据库地址。
- 验收首次发现正文和引用片段可能含相同文本，完善定位及存储断言。最终同时检查页面只有一条回答正文，数据库历史也只有一条对应的助手消息。

## 验证

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 158 项通过，含同日种子稳定性、历史与未来样本、就绪状态与失败状态 |
| `pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm build` | 通过 |
| 真实 PostgreSQL 19 的隔离测试库 | 应用业务迁移，初始化 LangGraph 检查点、写入拍场种子，`/health/ready` 实际返回 200 |
| `pnpm test:e2e`（已设隔离数据库） | 3 项通过。Chromium 真实发送混合消息，验证丢失确认响应后相同消息 ID 重发、原草稿只增一次版本、后续问答仅创建一次、问答单独重试、真实拍场推荐和重复确认预约回执 |
| `git diff --check` | 通过 |

验收使用了隔离容器，运行结束后移除了该容器。日常开发数据库未执行迁移或播种。真实 OpenAI、RAGFlow 与 Langfuse 的联调仍待进行。复现步骤见 [开发工具链](development-toolchain.md#业务端到端验收)。

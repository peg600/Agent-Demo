# 知识库问答与 Agent 工作流

TASK-008 r1 起实现知识与工具工作流，TASK-009 r1 起支持表单，TASK-015 r1 增加首答优化。真实服务和本地隔离验收分别记录在 [实施结果](result.md)。

## 已实现的链路

浏览器发消息 → 持久化用户消息和运行 → worker 领取租约 → 审核 FAQ、只读短路径或 LangGraph 规划 → 运行工具并保存答案 → SSE 通知前端。知识短路径使用混合检索与 cross-encoder 取证，通过一次有长度和时间上限的 DeepSeek 调用回答。低置信、有预算时最多增加一次 DeepSeek 重排。

agent-v2 的 read_only 模式开放知识问答、拍场查询/推荐和澄清。standard 模式还支持本地咨询预约，只有用户明确同意和确认后才提交，见 [表单与恢复](conversation-forms.md)。正式竞买登记、支付及未知意图返回能力范围说明。当前按子任务顺序拼接经过校验的回答，不额外让模型改写引用。拍场信息查询业务 PostgreSQL；真实及演示记录按目录来源区分。

前端仍使用 `/chat` 和 `/chat/:id`。页面显示当前运行、任务进度、取消、断线重连、错误及引用。回答正文只做文本展示，来源链接仅允许HTTP(S)。历史消息含持久化sources，刷新后仍可展示；旧存档消息保留原行为。

## 环境准备

除已有 `DATABASE_URL`、`SESSION_SECRET`、`WEB_ORIGIN` 外，需要：

| 变量 | 用途 |
| --- | --- |
| `CHECKPOINT_DATABASE_URL` | LangGraph检查点库连接，可指向同一业务库，使用独立workflow schema |
| `DEEPSEEK_API_KEY`、`DEEPSEEK_CHAT_MODEL` | 服务端通过 DeepSeek Responses API 生成结构化输出，默认模型 `deepseek-flash` |
| `DEEPSEEK_BASE_URL` | 默认 `https://api.deepseek.com`，测试使用本机协议替身 |
| `RAGFLOW_BASE_URL`、`RAGFLOW_API_KEY` | RAGFlow检索地址与凭据 |
| `RAGFLOW_DATASET_IDS` | 逗号分隔的知识库ID，最多20个 |
| `KNOWLEDGE_SOURCES_PATH` | 默认knowledge/sources.local.json，相对仓库根解析 |
| `KNOWLEDGE_FAQ_PATH` | 可选。审核 FAQ 的绝对路径或仓库相对路径。留空时关闭直接答复 |
| `RERANK_MODE` | `cross_encoder`（默认）使用 TEI，且低置信时可用 DeepSeek 重排。`none` 使用原检索顺序。旧值 `model` 和 `openai` 同样选择现有默认策略 |
| `RERANK_BASE_URL` | TEI 地址，默认 `http://127.0.0.1:8082`。本地服务无模型 API Key |
| `MAX_TASKS_PER_MESSAGE` | 默认5，上限5 |
| `MAX_TOOL_CALLS_PER_RUN` | 默认 8，上限 8。每轮调度按知识或拍场任务的领取次数计数，含自动重试和接管。对一个已分派计划最多接受三次用户主动发起的读任务重试，每次有独立预算 |
| `TOOL_TIMEOUT_MS`、`MODEL_TIMEOUT_MS` | 默认15000/60000；上限60000/120000 |

数据库准备后执行 `pnpm db:migrate`。第一次使用检查点时执行 `pnpm db:checkpoints`。前者应用 Drizzle 迁移 0000–0010，后者初始化 `workflow` schema。正常启动时需要已完成迁移和初始化。

将 [演示须知](../knowledge/demo-consultation.md) 上传到RAGFlow并完成解析和Embedding。复制 [来源样例](../knowledge/sources.example.json) 为knowledge/sources.local.json，填实际文档/知识库ID，核对版本及有效期后设approved=true。样例不是官方资料，默认未审核；本地映射文件已被Git忽略。细节见 [知识库接入](../knowledge/README.md)。

完成配置后用 `pnpm dev` 启动。API 和 worker 分进程运行；测试构造buildApp默认不启动调度，不会因健康检查偷偷连接服务。配置缺失会产生明确的运行失败或无法确认答案，不自动切换到假回答。

## 审核 FAQ

FAQ 文件的顶层是 `entries` 数组。每项提供 `questions`（独立且精确的问法）、`answer`（直接答复）、可选的 `details`（补充段）、`approved`、`effectiveAt`、`expiresAt` 和 `source`。`source` 包含 `id`、`documentId`、`title`、`version`、`excerpt` 和 `url`（HTTP(S) 或 `null`）。时间使用带时区的 ISO 8601。仅一条已批准且在有效期内的精确匹配时采用。业务审核后配置此文件。 [虚构测试示例](../tests/e2e/support/reviewed-faq.json)

## 接口与事件

普通消息通过 `POST /api/conversations/:id/messages` 排队。已有待填表单时，入口也可恢复该 run，或将含糊输入记录为 `clarified` 并在聊天中追问。同一 `clientMessageId` 与同正文重发时复用首次接受的动作。混合消息先续填，再创建后续只读问答。POST 只返回当前动作的一个 runId，直接澄清时为空。混合消息先返回原表单 runId。问答 run 创建后，Vue 通过同一条会话流收到带新 runId 和 userMessageId 的事件。当前会话有活动 run 时，新消息返回 409。

| 接口 | 行为 |
| --- | --- |
| `GET /api/conversations/:id/runs` | 同一数据库快照返回最近 20 个运行、eventCursor 和当前尝试的预览 |
| `GET /api/runs/:id` | queued/running/waiting_input/completed/failed/cancelled状态、固定错误信息、最后事件序号及表单定位信息 |
| `GET /api/conversations/:id/events?after=N` | 会话流，id 是 conversationId，N 是已处理的 conversationSeq。每条事件带 runId、run 内 seq 和 userMessageId |
| `GET /api/runs/:id/events?after=N` | 兼容旧客户端，N 是这个 run 的序号。两种流均支持 Last-Event-ID，优先于 query |
| `POST /api/runs/:id/cancel` | JSON空对象，要求同源Origin，取消幂等 |

SSE 统一使用 `event: run-event` 和持久化事件序号。审核 FAQ 含补充段时，`answer.preview` 携带直接答复。持久化任务计划推送按各项首次发布顺序累积的答复，重试和预约回执更新各自已显示的位置。仅包含澄清、失败或无证据的预览使用 `answer.preview.feedback` 或 `answer.preview.no_evidence`，页面据此记录反馈或证据不足，避免误计实质首答。最终文本事件包括 `answer.delta`（实质答复）、`answer.no_evidence`（证据不足）和 `answer.feedback`（澄清或服务反馈），与助手消息、来源及 `run.completed` 同事务提交。前端按序号重放和去重，以最终全文替换首段。每次批量读取重新核验会话归属及访客有效期。监听先就绪，再从已处理的游标补读。排队或运行中的任务保持连接；只剩等待输入或终态任务时，空闲两分钟发送 idle 帧并断开。心跳只保活，不续算空闲时间。前端遇到意外断流会重连，遇到 idle 后等用户下次发送或操作表单再连接。刷新页面先取运行快照与水位，再读取历史。`responseDeadlineAt` 是本轮答复截止时间，混合消息的独立问答继承该时限。

## 一致性和恢复

app.workflow_runs与app.run_events由Drizzle管理；messages增加run_id和sources。用户消息和运行同事务创建；每会话最多一个活动运行；最终助手消息按run唯一。访客归属在所有公开运行、事件和取消接口核验，不接受客户端owner字段。

执行器每秒检查队列和已到期工作，以 20 秒租约领取，每 4 秒续期，最多领取 3 次。答复预算从 API 进入时起算，包含排队，15 秒内没有结果时结束页面等待。过期只读运行进入 `RUN_TIMEOUT`，晚到结果受状态和令牌隔离。已接受的表单恢复有独立的写入核对与恢复时限，页面按实际保存状态展示。旧行缺少答复截止时间时保持兼容。

旧图恢复及规划阶段默认以 runId 作为 thread_id，通过 PostgresSaver 保存规划、工具预算和结果。显式重试独立问题时使用该 run 的新 checkpoint_id。历史 qa-v1 任务迁移后由统一图以只读权限恢复。执行器接管过期任务后读取检查点；已完成的图直接复用最终结果，未完成节点继续执行。恢复pending工具节点先增加预算，再允许重放。读操作可能重复，但不会重复保存助手消息。恢复次数、图版本不匹配或预算耗尽会安全失败，不无限重试。表单暂停和版本绑定续填详见表单文档。

新计划的只读任务直接使用持久化任务记录与结果。预约图使用独立且稳定的 task checkpoint_id。进入图执行时按检查点标识持有会话级 advisory lock，避免旧执行器与接管者并发写同一thread。锁连接查询按数据库超时等待实际结束，异常时销毁连接；不在后台查询还可能取得锁时提前归还连接。业务事务与检查点不是同一事务，所以采用“最终结果检查点 + 业务唯一约束/租约”处理崩溃间隙。

## 检索与模型边界

RAGFlow 的混合检索先验证审核清单和有效期，最多 10 个候选。TEI 对候选统一评分，预算 600 毫秒。首名分数低于 `0.50`，或首名低于 `0.75` 且与另一文档的最高分相差不到 `0.08`，视为低置信。分数只是模型归一化值，阈值需要按客服问答集校准。DeepSeek 仅在低置信且余量足够时重排一次，预算 1.5 秒，保留 4 秒给最终回答。TEI 超时、协议异常或预算不足采用原召回顺序。DeepSeek 超时或给出未知 ID 时保留 cross-encoder 排序，有效空列表返回证据不足。最多 5 个片段可用于生成和引用。 [TEI 重排协议](https://huggingface.co/docs/text-embeddings-inference/quick_tour#re-rankers)

普通解释等待模型返回完整的结构化 `answer` 和 `citationIds`，校验后才发布正文。当前 SSE 传输进度、可用的预览和最终答复，正文没有逐 token 转发。生成回答必须引用本轮候选，来源字段取自清单及检索结果。评测仍需检查引用对实际论断的支持。

保证金、退款和佣金采用可核对的条款原句。多个候选时，模型阅读问题与本轮资料，按适用对象、时期和条件选择原句、组织互补要点或分来源列示。程序核对来源和句子编号，只展示已召回的原文及来源。分来源展示可以保留不同场次的费率，同时提示需要核对的条件。结构化结果无效或超时则尽量列出可用原文。已审核且精确命中的 FAQ 仍可直接交付。

模型连接/服务端暂时失败最多重试一次；鉴权、配额和429不自动重试。规划结构/依赖错误最多修正一次，仍失败则澄清。工具可恢复失败最多重试一次，仍失败产生明确不可用说明，其余独立子任务可继续。

## 待联调与后续阶段

上线前以真实 DeepSeek、RAGFlow、审核知识及目标并发测量首答 P95、答复覆盖率和每条引用的证据支持度。隔离验收与尚未验证的项目见 [实施结果](result.md)。

实现参考 [Fastify Reply](https://fastify.dev/docs/latest/Reference/Reply/)、[Fastify 关闭生命周期](https://fastify.dev/docs/latest/Reference/Lifecycle/)、[LangGraph 持久化](https://docs.langchain.com/oss/javascript/langgraph/persistence)、[RAGFlow 检索接口](https://ragflow.io/docs/v1.0.0/http_api_reference) 和 [DeepSeek Responses API](https://api-docs.deepseek.com/api/create-response/)。

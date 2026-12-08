# Langfuse 追踪

TASK-025 r1。本机部署 Langfuse 4.86.0，项目为 `Gard Customer Agent`。应用模板默认关闭追踪。本机根 `.env` 中启用了项目凭据，修改后需要重新创建 API 和 worker 容器。[本地开发手册](local-development.md)

```dotenv
LANGFUSE_ENABLED=true
LANGFUSE_BASE_URL=http://127.0.0.1:3000
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_ENVIRONMENT=local
```

## 导出内容

| 观测点 | 记录内容 |
| --- | --- |
| `api.message` | API 核对会话归属后记录新消息受理。成功后记录对应 runId，与 worker 共享 sessionId；独立的 API trace 可在同一会话内查看。 |
| `agent.task` | 跨 worker 执行时，每次领取子任务建立一条独立追踪。通过 conversationId、runId 和服务端生成的 taskExecutionId 关联同一项的尝试。该任务的检索和模型调用位于这条追踪下。 |
| `agent.run` | 每次工作流领取及执行建立一条 trace。会话 ID 用于在 Langfuse 找到多轮记录，运行 ID、图版本、执行模式、尝试次数和是否恢复用于关联同一次运行。 |
| `model.<schema>` | 每次调用尝试记录一个 generation，包含模型名、尝试次数、耗时、可用的 token 用量和固定失败状态。模型输出通过 JSON 和结构校验后才标为成功。 |
| `ragflow.retrieval`、`tool.knowledge`、`tool.auction` | 数据集、候选片段、引用或命中拍场数量。 |
| `knowledge.rerank` | 候选数、cross-encoder 是否成功、是否低置信、是否因预算跳过，以及是否调用和采用 DeepSeek 兜底。 |
| `form.apply`、`form.submit` | 字段数量、草稿版本、缺项数量和预计版本。 |
| `run.timeout`、`lease.lost` | 工作流下的警告事件。 |

问题、提示词、历史、检索原文、模型回复、表单值、回执编号和异常原文均排除在业务采集字段之外。处理器只导出 Langfuse 埋点。媒体上传已关闭。省略 `LANGFUSE_BASE_URL` 时使用本机 `127.0.0.1:3000`。

SDK 在首次有凭据的运行中加载，按批导出。Worker 停止时刷新队列，API 关闭时关闭 provider。追踪初始化或记录出错时仍继续执行业务，工作流已执行时保留其原始结果或异常。当前工具观测记录已完成操作，模型失败与运行超时有独立状态。进程异常退出可能丢失尚未导出的批次。

## 浏览器首答

浏览器 User Timing 记录普通新发送到首个可见结果的时间。`gard.chat.first_useful_answer` 是实质答复，`gard.chat.no_evidence` 是证据不足，`gard.chat.feedback` 是澄清或服务反馈，`gard.chat.response_wait_timeout` 是等候到期。进度事件不计入首答。指标名称使用固定值。浏览器条目仅本地可见，也可以由 Chromium 验收读取。

以实际用户读答为样本测首答 P95，并同时查看有效答复覆盖、未获证据率和超时率。混合消息使用相同的页面截止时间，需要分别采样。

## 验证

本地测试使用实际 Langfuse SpanProcessor 加内存 exporter，核对属性、模型重试结果、原始异常隔离、第三方 span 过滤以及超时和租约丢失事件的父子关系。启用自托管实例后，用虚构会话在 Langfuse 查找 `agent.run`，核对会话关联、模型用量、错误状态和子记录。

本机 4.86.0 的 events_only 模式支持用项目密钥访问 `GET /api/public/v2/observations?sessionId=<conversationId>&fields=core,basic,usage,model,metadata,time`。用根观测的 `metadata.runId` 匹配业务运行，用 `parentObservationId` 查看模型和工具的归属。

## 知识问答不可用时

1. 看 `/health/ready` 区分业务库、检查点库和配置问题。就绪检查通过后，使用值班环境的已审核样题运行[知识探针](evaluation.md#实际知识服务探针)。监控可定期执行该命令，按退出码告警。样题只使用公开信息。
2. 探针返回 `RETRIEVAL_UNAVAILABLE` 时检查 RAGFlow 的连通性、鉴权和数据集权限。服务可达而 `retrieved=false` 时，核对文档是否完成解析、dataset ID、审核清单与有效期。`retrieved=true` 但事实或引用未命中时，检查该次重排结果、条款适用范围和生成路径。
3. 从聊天入口分别问一条已配置的精确 FAQ 和一条简单的拍场查询，确认可用范围。如果只有知识检索受影响，保留这两条路径。将恢复条件定为同一探针重新返回成功且聊天能收到有来源的实质答复。
4. 用户反映首答慢时，从发送开始采样。比较浏览器首个有效答案、数据库中 run 的创建与领取时间，以及检索、重排和模型 span。按 FAQ、拍场目录、普通 RAG 分组统计 15 秒内有效答复数与可答请求总数，超时计入分母。同时报告有效答复样本的 P95；单独记录确实没有证据的问题。隔离环境的故障演练使用业务端到端测试中的 RAGFlow 503 开关。

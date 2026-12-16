# TASK-039 r1 · 实施记录

实施中。基线与验证范围见[本轮任务](task.md)。M1 复验通过，35 件拍品和 84 个片段有效。

## M2 · 契约、Runtime 和首条真实链路

- Pydantic v2 的 Python 输出由原始 Zod 对照，`node backend/baseline/check-contracts.mjs` 覆盖 18 个契约的 70 个样例。双模式、旧计划、非法依赖、越权和结果投影见 tests/test_contracts.py。严格校验、取消、预算、503 独立预留、重复调用和证据更新见 tests/test_runtime.py。两组共 24 项通过。
- PG 并发领取、计费尾额竞争、撤销和过期写入测试 6 项。FastAPI 与 PostgreSQL 实测 HTTP 和双游标对照，原 13/14 条 SSE 及各 7 条续传相同。API 6 项通过。详见 backend/tests/test_dispatch.py、test_api.py。回放使用合成结果。
- 实际运行 `node backend/baseline/browser.mjs`。无头 Chromium 访问 5174 Vue，通过 3002 API、隔离库、两个独立 Worker 和真实 ES 返回图录 2608 的“四尾”证据。刷新后仍可读。两类 SSE 各 7 条，游标 1 后各 6 条均与原后缀一致。此场景为确定性详情，未调用模型。

## M3 · 离线入库与发布

- `backend/src/gard/ingestion/` 中的 Agent、解析、反馈、队列和发布服务由 `backend/ingest.mjs` 启动。仅挂只读输入并按作业开放能力，Docling/OCR 在禁网子容器执行。运行 `./backend/check.ps1 -Suite ingestion -Cases tests/test_ingestion_agent.py,tests/test_ingestion_store.py,tests/test_ingestion_files.py` 共 32 项通过，覆盖接管、部分重试、取消、版本竞争、受限工具与原题集复测。固定响应的反馈、预算与回归阻断用例仅证明分支。另以 `GARD_TEST_DOCLING=1` 运行 `node --test backend/docling/bridge.test.mjs`，两项通过，真实往返 PDF、Word 与局部 OCR。
- 使用 `backend/ingestion-samples` 合成资料。结构拍品 990039001 因嵌套向量步骤被挡，修正步骤归属校验后重试复用已核实抽取。TEI、独立 ES 索引、读回、审核、发布、撤回通过。非模板 990039002 走真实 DeepSeek 的 extract_lot_features 与 verify_lot_evidence，第 1 轮证据有效，输入 499、输出 125 Token，止于待审。
- 首版提货规则 af7b53ea 使用真实模型在条款和表格策略中选择 use_clauses，第二轮确认。隔离 RAGFlow 的人工题 1/1，自动题 1/2，答案不符且无改善，进入复核，无法发布。关联原项修订后 75c42660 采用规则模板，人工题 1/1，自动题 2/2，独立审核、发布、撤回均通过。两次输入有变化，不能据此推算同题自动修复改善率。原资料没有写入。

## M4 · 在线规划、子图和判断

- `backend/src/gard/agents/` 新增主控、跨轮指代、拍品与拍场、规则和综合判断。主控在专场绑定失败时只纠正一次。只读任务不能生成预约。通用规则与指定场次分开检索。额外依赖通过受限请求交由 M5 调度，模型无法指定内部 ID 或直接改写结论。
- `check.ps1` 在 qa 运行 test_supervisor、test_runtime、test_coordination、test_policy 共 41 项，在 api 运行 test_catalogue 10 项通过。含 PG 当前版本、跨会话引用拒绝、模拟固定排序、冲突、邻近条款、例外和证据不足。原 ES 账号访问新别名实测 403。仅对新别名签发八小时 read 密钥，重新 up 可以轮换。
- 首轮真实联调发现嵌套引用序列化异常，以及输入 7 位图录号时去敏后模型错用上件作品。修正 Runtime 序列化、明确编号直查与规划条件核验，补充署款指代与原文不足提示。在 3002 上执行 `backend/acceptance/live.py lot follow missing rule similar model sessions`，七问均完成，原错例改为无匹配。实测 2608、同一拍品追问、5 场书画、提货规则文档及版本、相似首件 2632 和模型规划。无头浏览器再验刷新和两条事件流通过。实模结果是一次样本，自动匹配只查关键词，作用域与版本交由专项断言核查。

## M5 · 持久化调度与预约恢复

- `repositories/dispatch.py` 和 `choices.py` 在事务内核对租约、依赖、配额、发布版本、候选版本与定向重试。25 项 PG 测试通过，覆盖首发顺序 A → A+C → A+C+B、锁内追加或复用依赖、双 Worker 竞争、失效租约、回退互斥和原位重试。API 19 项通过，额外的 test_api_restart.py 在独立 Uvicorn 子进程退出后恢复并确认原成功项不再领取。两个专用 Cookie 名避免同浏览器端口冲突。慢路由实测答复截止时间从 HTTP 入口计算。
- `agents/forms.py`、`repositories/forms.py` 通过 13 个 PG 用例。包括回执提交后进程退出、独立连接与图恢复、用户同意和最终确认分离。真实无头测试 `node backend/acceptance/recovery.mjs --restart` 覆盖 Vue 草稿与两项“大观”澄清并存，重启 API 与两个 Worker 后点选，旧选择 409，草稿保持原值。首次确认 202，重复确认 200，刷新后回执相同。身份与联系方式在本地解析，模拟模型路由另测。
- `official.mjs` 校验官网中国当代书画图录固定 SHA-256 和第 9 页。初版规则题命中但回答不符，改为严格保留金额单位与限定词。文档新摘要的旧读回路径首次失败，经统一版本函数修复后重试。原人工题 1/1，独立自动题 3/3，线上回复命中金额、版本和原文页链接。异场及现场 0 条引文，撤回后无依据不承诺。该样本只在 integration 短暂发布。测试期限不代表官方条款时效。
- 独立评审已发现跨库共享临时 ES 文档可能误清理，改为按数据库隔离索引与别名，清理前再验元数据，原 ingestion 测试库保留首个独立索引。

## M6 · 联合验收与独立复核

- [验收记录](task039-validation.md)和[脱敏计量](task039-metrics.json)保留首次错误和复测、适用分母及无证据范围。build.ps1 离线构建 gard-python:039 并验证导入。仅构建 @gard/contracts 和 apps/web 通过。verify.ps1 的 TypeScript、Ruff、Zod、Node 回放、Docling 和浏览器均通过。已运行各组最新结果为 41、81、31、13、44、47，共 257 个 Python 用例。CI 仅配置，未触发远程执行。
- 独立评审发现的问题和修复见验证记录。补充进程退出实验发现在线、离线及 probe 直接判断 asyncio.wait 返回元组，超时也会结束续租。现读取已完成任务集合，短租约缩短间隔。test_ingestion_store 用真实子进程连续续租四次，强制退出后第二次领取复用原步骤。test_dispatch_heartbeat 模拟等待和丢租后取消。修复后重跑调度与入库两组。
- 业务题、专场列表、详情、混合负载和历史三组均有真实样本。30 页 OCR、混排 Word、5 个实模抽取字段末轮通过。例外题改善与否定题退化并存，另一次生成证据不成立，均未误发。控制变量和可推广性限制见验证记录。真实运行证明局部行为，尚不支持日常切换。

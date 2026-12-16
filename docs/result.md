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

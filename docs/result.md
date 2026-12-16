# TASK-039 r1 · 实施记录

实施中。基线与验证范围见[本轮任务](task.md)。M1 复验通过，35 件拍品和 84 个片段有效。

## M2 · 契约、Runtime 和首条真实链路

- Pydantic v2 的 Python 输出由原始 Zod 对照，`node backend/baseline/check-contracts.mjs` 覆盖 18 个契约的 70 个样例。双模式、旧计划、非法依赖、越权和结果投影见 tests/test_contracts.py。严格校验、取消、预算、503 独立预留、重复调用和证据更新见 tests/test_runtime.py。两组共 24 项通过。
- PG 并发领取、计费尾额竞争、撤销和过期写入测试 6 项。FastAPI 与 PostgreSQL 实测 HTTP 和双游标对照，原 13/14 条 SSE 及各 7 条续传相同。API 6 项通过。详见 backend/tests/test_dispatch.py、test_api.py。回放使用合成结果。
- 实际运行 `node backend/baseline/browser.mjs`。无头 Chromium 访问 5174 Vue，通过 3002 API、隔离库、两个独立 Worker 和真实 ES 返回图录 2608 的“四尾”证据。刷新后仍可读。两类 SSE 各 7 条，游标 1 后各 6 条均与原后缀一致。此场景为确定性详情，未调用模型。

# 知识检索的 cross-encoder 重排实施结果

TASK-015 r2，2026-12-06，依据 DEC-015、DEC-016。首答优化的 [r1 验收](history/TASK-015/r1-01-result.md)单独保存。

## 实施

- 默认由应用调用 GPU TEI 的 `BAAI/bge-reranker-base` 对 RAGFlow 审核过滤后的候选评分。快路径和规划路径共享策略，最多评分 10 个候选，最多给回答模型 5 个。审核 FAQ 和直接目录查询继续独立交付。
- TEI 单次预算为 600 毫秒。只有评分低或首名与另一文档接近，且能给生成答案保留 4 秒时，才让 DeepSeek 在 1.5 秒内尝试重排一次。它只能选候选 ID。TEI 失败时使用 RAGFlow 顺序，DeepSeek 失败时使用 cross-encoder 顺序。空证据仍以原交付协议给用户。阈值、退化条件和观测字段见 [知识工作流](knowledge-workflow.md)和 [观测](observability.md)。
- 本地 `.env` 使用 `RERANK_MODE=cross_encoder`、`RERANK_BASE_URL=http://127.0.0.1:8082`。独立 GPU 服务 `tei-rerank` 自动下载并缓存模型，启动及检查方式见 [Docker 本地配置](docker-local.md)。

## 验证

- Compose 合并配置通过。离线评测集 13 个用例通过格式校验。
- `pnpm test` 通过 25 个测试文件、226 个用例。`pnpm lint`、`pnpm typecheck`、`pnpm build` 和 Prettier 检查通过。测试覆盖高置信、低分或近分、服务不可用、异常评分或候选 ID、预算不足和取消。
- 隔离 PostgreSQL 上的 `pnpm test:e2e --workers=1` 通过 9 项 Chromium 验收。协议替身覆盖高置信候选重新排序、低置信 DeepSeek 兜底及有效引用，原有 FAQ、超时和表单回归通过。
- 本机 RTX 5060 Ti 上的 `tei-rerank` 已健康，日志确认 CUDA 加载，`/info` 返回 `BAAI/bge-reranker-base` 和 `float16`。通过应用的实际适配器串行复测 12 次，每次 10 个虚构中文候选，相关片段均排第一。预热后中位数 23 毫秒，最大 38 毫秒。首次下载时 safetensors 请求失败，TEI 自动下载同仓库的 PyTorch 权重后启动成功。

## 真实服务验收

- 当前根 `.env` 与进程仍缺 `DEEPSEEK_API_KEY`、`RAGFLOW_API_KEY`、`RAGFLOW_DATASET_IDS`。生产混合检索、真实 DeepSeek 低置信兜底、基于业务语料的阈值校准和首答 P95 尚未测量。

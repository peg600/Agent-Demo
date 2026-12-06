# RAGFlow 本地向量模型实施结果

TASK-013 r2，2026-12-05，依据 DEC-006、DEC-012、DEC-013。上一轮 DeepSeek API 迁移及替身测试见 [r1 实施结果](history/TASK-013/r1-01-result.md)。

## 实施

- `infra/ragflow/compose.yaml` 增加 Hugging Face TEI CPU 服务，默认服务 `Qwen/Qwen3-Embedding-0.6B`。TEI 从模型仓库下载并复用 G 盘 `data/ragflow/tei` 缓存。服务只在 RAGFlow 容器网络监听，RAGFlow 使用 `http://tei:80`。首次下载期间可先打开 RAGFlow 网页。
- `infra/ragflow/.env.example` 声明 `TEI_MODEL`，`scripts/prepare-data.ps1` 准备忽略提交的持久目录。现有环境文件通过 Compose 的同一默认值启用模型。
- `README.md`、`docs/docker-local.md` 和 `docs/local-development.md` 更新首次启动、账号默认模型、数据集选择及已有向量索引迁移说明。RAGFlow 会列出 Builtin 模型，账号默认值与数据集仍各自设置。架构与决策已同步。

## 验证

| 检查 | 结果 |
| --- | --- |
| `pwsh -NoProfile -File scripts/prepare-data.ps1`、`git check-ignore data/ragflow/tei` | 通过，模型绑定目录位于 G 盘并由 Git 忽略 |
| `docker compose config --quiet`、合并配置检查与 `git diff --check` | 通过，模型名、内部 URL、启动依赖、缓存挂载及无宿主端口符合预期 |
| TEI 镜像及首次下载 | 官方 `cpu-1.10` 镜像拉取成功。空缓存首次启动自动下载模型，容器启动至权重可用约 31 分钟，权重约 1.19 GB，其 SHA-256 与 Hugging Face 一致 |
| TEI 中文推理与缓存复用 | 两条中文输入各返回 1,024 维向量。按最终 Compose 重建后复用缓存，读取权重约 4 毫秒，CPU 加载和预热后服务健康 |
| RAGFlow 数据集索引与检索 | RAGFlow v1.0.0 健康。显式选择 `Qwen/Qwen3-Embedding-0.6B@Builtin` 创建隔离数据集，通过 Add chunk 写入虚构中文内容，`POST /api/v1/retrieval` 返回该片段。已删除本轮临时数据集 |
| RAGFlow 独立模型接口 | 探测 `POST /api/v1/embeddings` 时返回模型元数据不可用。项目对接的是验证通过的 `/api/v1/retrieval`。独立模型接口未纳入本轮适配 |

## 剩余配置

- 项目根 `.env` 的 `DEEPSEEK_API_KEY`、`RAGFLOW_API_KEY`、`RAGFLOW_DATASET_IDS` 尚未填写。正式演示文档的导入解析、审核来源映射和 Agent 真实服务链路仍待配置。
- 本轮为向量部署。RAGFlow Chat 和 Agent 使用 DeepSeek 的方案见 DEC-012，应用层重排由 `RERANK_MODE` 决定。

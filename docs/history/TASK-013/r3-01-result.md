# RAGFlow GPU 向量推理实施结果

TASK-013 r3，2026-12-05，依据 DEC-006、DEC-013、DEC-014。[上一轮 CPU 验证](history/TASK-013/r2-01-result.md)

## 实施

- `infra/ragflow/compose.yaml` 为 TEI 使用适配 RTX 50 系列的 `120-1.10` 镜像，分配一张 NVIDIA GPU，以 FP16 运行 `Qwen/Qwen3-Embedding-0.6B`。沿用 G 盘缓存、内部地址、模型标识和最大批次 token 配置。RAGFlow v1.0.0 的内置 DeepDoc 由 CPU 执行。
- 同步架构、Docker 指南和本地启动手册。首次部署所需模型自动下载原有公开权重。

## 验证

| 检查 | 结果 |
| --- | --- |
| GPU 透传 | Docker Desktop WSL2 容器可见 RTX 5060 Ti，计算能力 12.0 |
| Compose 配置 | 解析通过。向量容器分配一张 NVIDIA GPU，RAGFlow 继续以内部地址访问，模型和缓存匹配 |
| CUDA 推理与缓存 | `docker compose up -d --pull never --wait --wait-timeout 180 ragflow-cpu` 通过。TEI 按 `Float16` 在 CUDA 加载 FlashQwen3 并健康运行，RAGFlow 同时健康。已有模型权重在约 5 毫秒内从缓存读取 |
| CPU 与 GPU 向量对照 | Docker 网络内以同一 TEI `/embed` 端点测试两条虚构中文和一条英文。均返回 1,024 维，三个 CPU/GPU 向量对的最低余弦相似度为 0.99999856 |
| RAGFlow 索引与检索 | 临时数据集通过 Add chunk 写入虚构中文内容，带临时 API Key 调用 `/api/v1/retrieval` 成功检索到该片段。已删除测试数据集并撤销临时密钥 |

本轮保留一个无测试数据的本地验证账号。当前初始化文件中的管理员凭据无法登录管理接口，账号清理未执行。正式演示库和 Agent 外部凭据配置见 r2 记录。

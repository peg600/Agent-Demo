# DeepSeek 与 RAGFlow 本地向量模型

TASK-013 r2，待验收，2026-12-05。基线为 `69c690c`、TASK-012 与 TASK-013 r1 的工作区及架构 v13。本轮引用 DEC-006、DEC-012、DEC-013。r1 交接见 `history/TASK-013/r1-01-*`。

用户此前要求完全停用 OpenAI，并授权这次核实 RAGFlow 自动下载模型并配置适合的模型。Agent 与 RAGFlow Chat 使用 DeepSeek。RAGFlow v1.0.0 的 Builtin 向量供应商通过独立 CPU 推理服务请求 `Qwen/Qwen3-Embedding-0.6B`，首次启动下载并缓存。应用层 DeepSeek 重排沿用 DEC-012。

## 验收

- 根 Compose 可以启动 CPU Embedding 服务。RAGFlow 使用同一 Docker 网络内的服务名，模型缓存放在 G 盘，推理端口仅对容器网络开放。
- 选用固定版本 RAGFlow Builtin 列表中的中文可用模型，记录启停、自动下载、数据集选择及更换索引步骤。
- 验证 Compose 解析、服务就绪和一条虚构中文文本的向量响应。新/现有 RAGFlow 数据集均须按实际验收范围记录，不覆盖既有数据集或密钥。

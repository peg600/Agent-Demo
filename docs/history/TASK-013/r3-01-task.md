# RAGFlow 向量推理切换至 GPU

TASK-013 r3，待验收，2026-12-05。基线为 `69c690c` 与 TASK-013 r2 的工作区及架构 v14。依据 DEC-006、DEC-013 与本轮决定 DEC-014。前一轮记录见 [任务](history/TASK-013/r2-01-task.md) 和 [结果](history/TASK-013/r2-01-result.md)。

用户要求“按你说的把能用gpu的地方用上gpu”。本轮把现有 Qwen 向量服务切换至 RTX 5060 Ti 的 CUDA 镜像，继续使用同一模型、缓存和 RAGFlow 内部服务地址。RAGFlow 开源版 v1.0.0 的内置 DeepDoc 使用 CPU。对话与应用层重排使用 DeepSeek API。

## 验收

- 根 Compose 为 TEI 分配一张 NVIDIA GPU。RAGFlow 仍从 Docker 内部网络请求向量，模型和 G 盘缓存路径沿用 r2。
- 验证 TEI 日志中的 CUDA 启动、中文向量维度以及与现有 CPU 向量的相似度。验证 RAGFlow 临时数据集的写入和检索，清理本轮创建的测试数据。

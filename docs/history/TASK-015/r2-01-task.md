# 知识检索的 cross-encoder 重排

TASK-015 r2，待验收，2026-12-06。基线为 `69c690c`、现有工作区和架构 v17。依据 DEC-015、DEC-016。首答优化的 [r1 任务](history/TASK-015/r1-01-task.md)与[验收](history/TASK-015/r1-01-result.md)已归档。

用户要求重排采用 cross-encoder，并将现有 DeepSeek 重排用作低置信度兜底。用现有 NVIDIA TEI 镜像单独运行中文适用的 BGE cross-encoder。现有 RAGFlow 检索和引用交付继续使用。

## 验收

- 两条知识检索路径默认使用有时限的 cross-encoder。低置信且回答预算充足时调用一次 DeepSeek 重排。重排输出只能选择有效检索结果。
- 评分服务不可用、返回异常、预算不足和 DeepSeek 失败分别验证。记录重排路径，保留 8.5 秒知识快路径和 15 秒整轮截止时间。
- 验证 Compose、GPU 模型及 `/rerank` 协议。无法上线实测时注明凭据、配置或外部依赖限制。

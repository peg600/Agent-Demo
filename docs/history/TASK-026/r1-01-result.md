# 客服工作流导出结果

TASK-026 r1，待验收，2026-12-06。架构基线 v27。[前一轮结果](history/TASK-025/r1-01-result.md)

依据 `apps/api/src/agent/engine.ts`、`apps/api/src/agent/form-engine.ts` 的显式边和条件路由整理了三份 Mermaid 源图。图外知识快路径单列；当前工作流中的任务路由菱形代表条件边。确认后提交、需要修正时返回等待、查询重试和进入下一任务均已标明。

- [运行入口与知识快路径](01-worker-routing.mmd)
- [当前问答与咨询预约图](02-agent-v2.mmd)
- [只读问答图](03-qa-v1.mmd)
- [三页 A4 PDF（修正版）](../../../output/pdf/customer-agent-workflows-r2.pdf)

以 Mermaid 11.12.0 本地渲染同一批图稿生成 PDF。对照源码核对了当前图的 9 个命名节点和兼容图的 4 个命名节点及其路由。qa-v1 也承担新创建的表单期只读问答，包括独立插问及混合消息中的问答部分。使用 pdfinfo 核对页数，使用 pdftoppm 渲染并逐页目检中文、节点与连线。此次仅导出文档，无需调用模型或运行客服。

# 客服知识库资料

[2026-12-06 嘉德官网资料快照](guardian-2026-12-06.json) 包含买家及卖家指南、当日日程核对结果及近期秋拍专场。每份文档保留官网 URL，每个 chunks 项对应一个业务问答或拍场条目。两个本地 RAGFlow 数据集已完成切片和索引，数量、校验方式与复核期限见[导入结果](../docs/history/TASK-019/r1-01-result.md)。

运行时根目录 `.env` 的 `RAGFLOW_DATASET_IDS` 指定检索范围，`sources.local.json` 关联本机生成的 dataset ID、document ID、官网 URL、版本、审核状态与引用期限。应用只引用已审核且处于期限内的资料。更换 RAGFlow 实例或重新上传文档后，需要使用新实例返回的 ID 更新映射。[映射模板](sources.example.json) · [检索工作流](../docs/knowledge-workflow.md)

`demo-consultation.md` 是独立的虚构开发资料。业务 PostgreSQL 的真实目录可用 `pnpm db:sync-guardian` 同步同一批已核对的 44 个专场。[业务目录说明](../docs/auction-catalog.md)

# TASK-038 r1 · Python M0～M1

2026-12-16，待验收。用户授权按迁移计划和矩阵先完成 M0～M1，保留 Node.js，不影响日常环境。依据 [DEC-034](decisions.md#dec-034-python-并行迁移与首轮范围)、[计划 v2](../PYTHON_MIGRATION_PLAN.md)、设计 v3.3、架构 v38 和 [Node 矩阵](requirements-matrix.md)。原任务和结果已[归档](history/TASK-037)，仍待验收。

- M0 从 `node-v1.0` 固化目录、发布关系、测试资产、运行环境与代表场景。为全部 82 个原 ID 建独立 [Python 跟踪表](python-matrix.md)。用隔离 PG 复现 Node 行为，保存 HTTP、两类 SSE 及跨语言摘要样例。
- M1 仅在 `codex/python-backend` 工作树搭建 uv、Python 3.13、Alembic、独立检查点及就绪验证。验证 0014 结构与白名单逐行一致，运行表为空，验证 UTF-16、图录 2608、ES 全部有效版本、规则片段和引用、未批准与撤回不可见。覆盖 P3-01、P4-01、P4-04、P7-01～03、I1-01～03、I5-02、I5-05、I6-02 的部分基础行为。
- 所有 ID 的完整 Python 行为仍开放。M2～M7、切换、重建索引和旧数据清理不在本轮范围。日常库只读，写入仅限独立资源。按 [协作约定](collaboration.md)保留验证和独立复核记录。

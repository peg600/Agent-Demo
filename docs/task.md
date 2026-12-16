# TASK-041 r1 · Supervisor 规划 A/B 实验

2026-12-16，待验收。用户要求另开分支和 worktree 实验重构 Supervisor，做 A/B 测试并沉淀可复述案例。依据 [DEC-037](decisions.md#dec-037-supervisor-独立实验)，基线 3c04bba、架构 v41、设计 v3.3。上轮记录见 [TASK-040](history/TASK-040)。

- [Python 矩阵](python-matrix.md) P2-03、P9-02/03，兼查 P1-01/02、P2-01/02/04、P9-01。按[预案](task041-protocol.md)核验依赖、业务结果、时延、调用与超时，保留失败和局限，产出复现脚本、证据、复盘和简历示例。
- 仅限 codex/supervisor-ab。保留原规划器与默认配置，不动日常部署、数据、模型供应商及协议，不合并或发布。原 P2-03 和历史召回与补救限制继续跟踪，业务排序和离线修复不在本轮。

2026-12-16 文档补记。按用户要求将优化过程、对照结果与适用边界追加到 [DEC-037](decisions.md#dec-037-supervisor-独立实验)。本次只核实实现和证据，沿用 TASK-041 r1 的实验范围与待验收状态。

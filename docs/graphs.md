# 本项目的图（Mermaid 源）

图中节点和条件边依据工作流源码整理。

## 1. 系统架构

```mermaid
flowchart LR
  B["浏览器 Vue 3"] -->|REST| A["Fastify API :3001"]
  A -->|SSE 事件| B
  A -->|写消息 + 建 run| P[("PostgreSQL app")]
  W["Worker 副本"] -->|领取规划或子任务| P
  W -->|claim / lease / complete| P
  W -->|graph.invoke| G["LangGraph 图"]
  G -->|规划 / 作答 / 重排| O["DeepSeek Responses API"]
  G -->|检索| R["RAGFlow :8080"]
  G -->|checkpoint| C[("PostgreSQL workflow")]
  G -->|工具读写| P
```

## 子任务的执行与交付

```mermaid
flowchart LR
  P["规划并保存 A、B、C 的顺序"] --> A["worker 领取 A"]
  P --> B["另一个 worker 领取 B"]
  A --> C["A 的结果入库，C 可领取"]
  A --> Q["任务结果提交即发布"]
  B --> Q
  C --> Q
  Q --> S["会话 SSE，按 runId 展示累计答复"]
```

A 和 B 可同时执行，C 只依赖 A。A 先完成就先展示 A。若 C 在 B 之前完成，下一段回复立即展示 C，最后追加 B。若 A 是预约，待填提示即可占据展示位置；依赖预约最终结果的 C 仍需等预约完成。

## v28 工作流导出

当前实现使用一张 agent-v2 图。服务端在创建 run 时固定 standard 或 read_only 模式，后者只允许知识问答、拍场查询和澄清。

1. [worker 执行入口与知识快路径](../output/pdf/01-worker-routing.mmd)
2. [标准与只读共用的 LangGraph 节点及条件边](../output/pdf/02-agent-v2.mmd)
3. [混合消息的 A、B 与独立重试](../output/pdf/03-form-question-retry.mmd)

[三页 A4 工作流 PDF](../output/pdf/customer-agent-workflows-v28.pdf)。Mermaid 源文件可直接编辑并通过 Mermaid CLI 导出。

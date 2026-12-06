# 本项目的图（Mermaid 源）

> SVG 图是手绘的示意版本，下面 Mermaid 才是「结构唯一事实来源」。改动图后请同步两边。

## 1. 系统架构

```mermaid
flowchart LR
  B["浏览器 Vue 3"] -->|REST| A["Fastify API :3001"]
  A -->|SSE 事件| B
  A -->|写消息 + 建 run| P[("PostgreSQL app")]
  A -->|wake| W["Worker 轮询"]
  W -->|claim / lease / complete| P
  W -->|graph.invoke| G["LangGraph 图"]
  G -->|规划 / 作答 / 重排| O["DeepSeek Responses API"]
  G -->|检索| R["RAGFlow :8080"]
  G -->|checkpoint| C[("PostgreSQL workflow")]
  G -->|工具读写| P
```

## 2. agent-v2（qa-v1 超集：多了 consultation）

```mermaid
flowchart TD
  S(["START"]) --> plan["plan<br/>拆解任务 DAG"]
  plan --> route{"route()"}
  route -->|普通任务| reserve["reserve<br/>预占工具预算"]
  route -->|consultation| fp["form_prepare<br/>抽字段 / 建草稿"]
  route -->|任务耗尽| finish["finish<br/>拼接答案"]
  reserve --> execute["execute<br/>知识检索 / 拍场查询"]
  execute -->|可恢复错误| reserve
  execute -->|下一任务| route
  fp --> fw["form_wait<br/>interrupt() 挂起"]
  fw -->|confirm| fs["form_submit<br/>幂等提交"]
  fw -->|update| fparse["form_parse<br/>抽取补充字段"]
  fparse --> fapply["form_apply<br/>更新草稿 / 版本"]
  fapply --> fw
  fs -->|已提交| route
  fs -->|未提交| fw
  finish --> E(["END"])
```

## 3. qa-v1（旧图，无表单）

```mermaid
flowchart TD
  S(["START"]) --> plan["plan"] --> reserve["reserve"] --> execute["execute"]
  execute -->|retry 或有剩余任务| reserve
  execute -->|任务耗尽| finish["finish"] --> E(["END"])
```

## 4. 出图方式

```bash
# A. 项目内导出 Mermaid（需把 graph 构建抽成可导出函数，见 scripts/graph.ts 草案）
pnpm tsx scripts/graph.ts > docs/graphs/agent-v2.mmd

# B. Mermaid CLI 出 PNG / SVG
npx @mermaid-js/mermaid-cli -i docs/graphs/agent-v2.mmd -o docs/graphs/agent-v2.png

# C. 在线粘贴：https://mermaid.live
```

# 评测与回归

TASK-010 r2。数据集 `evals/cases/core.json` 含 13 条虚构用例，覆盖知识、拍场、多任务、咨询表单、澄清、业务边界和提示注入。

## 运行

```powershell
pnpm eval -- --validate
pnpm eval
pnpm eval -- --case=knowledge-commission
pnpm test
```

`--validate` 校验数据结构与用例 ID。常规评测需要在根环境配置 `DEEPSEEK_API_KEY`，默认模型为 `deepseek-flash`，可通过 `DEEPSEEK_CHAT_MODEL` 指定。它运行真实 LangGraph，检索、拍场、表单和检查点使用本地测试数据与内存替身。常规评测产生控制台结果及 `evals/reports/latest.md`、`latest.json` 和带时间戳的 JSON。

报告包含每条用例的实际任务、每轮状态、引用文档 ID、内存提交次数和耗时。总体通过率须达到 `EVAL_MIN_PASS_RATE`（默认 0.8），且标记 `critical` 的每条用例都须通过。首次运行真实模型后保存报告作为回归基线。

## 断言

| 字段 | 验证内容 |
| --- | --- |
| `planTypes`、`forbidPlanTypes` | 同一次执行的内部 `task.started` 事件所记录的任务类型。 |
| `status`、`answerIncludes`、`answerExcludes` | 最终答复或中断追问及每轮运行状态。 |
| `percent`、`sourceDocumentIds` | 回答的数字费率和引用的精确文档集合。佣金用例校验 15% 与实际引用的来源。 |
| `minSources`、`maxSources` | 引用数量。无证据用例要求零引用且明确说明无法确认。 |
| `formMissing`、`formStatus`、`formFields`、`submissionCount` | 草稿缺项和状态、关键字段的实际值及生成回执的次数。 |

咨询主用例复用同一个运行 ID、内存检查点和表单实例，依次经历追问、补填、改值、明确确认和重复确认。确认之前应产生零张回执，重复确认后应返回同一答案和回执。另一条用例在确认前中止信号，检查图拒绝执行且提交数为零。仓储测试另走真实取消方法、使用模拟数据库驱动验证草稿关闭、取消事件只记一次，旧执行器不能写入预约。

本地测试注入脚本化模型，通过真实评测运行器验证错费率、错引用、错执行路径、表单多轮和关键用例门禁。确定性断言只识别已定义的文本及数字格式。模型实际通过率、RAGFlow 召回质量及 PostgreSQL 并发事务需单独联调。

## 实际知识服务探针

在测试数据集中选一条已审核、仍生效、答案稳定的拍卖会问题。准备清单中的真实文档 ID 和应出现在回答中的事实。下面三个参数均为示例，部署时换成本环境审核过的值。

```powershell
pnpm --filter @gard/api probe:knowledge --question "演示预展是什么？" --document "reviewed-preview-guide" --contains "正式开拍前"
```

探针使用应用配置的 RAGFlow、审核清单、重排策略和知识回答函数。它直接走知识检索，便于单独定位该项能力。JSON 输出包含预期文档是否被召回、是否被引用、回答是否含预期事实、检索和总耗时。业务断言失败、服务异常或总耗时达到 15 秒时退出码为 1，缺少调用参数为 2。默认只输出计数、布尔状态、固定错误码和耗时。常规生成问题会使用模型额度。首屏体验和排队仍须从聊天入口计时。

# Python 迁移验证

## M0 · 从根目录复现

从 `node-v1.0` 保留的 Node 源码与锁文件构建。Node 24.18.0、pnpm 10.34.9、PostgreSQL 19.0。原始数据只在旧工作树，提交的 [清单](baseline/manifest.json) 只含公开标识、校验值和时间。57 份已跟踪资产包含原迁移、种子、规则、金标、评测和 Docling 配置。旧本地 task033 拍品原件只记 SHA-256。新检查点不借用任何旧表。

在 Python 工作树根目录使用 PowerShell。先运行 `./backend/start-isolated.ps1 -NodeBaseline` 创建独立数据库。每次集成测试换新的库名后缀，脚本会拒绝已初始化的基准库。回放库可重复使用。

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
node backend/baseline/replay/capture.mjs
$pass = (Get-Content .local/migration.env).Split('=')[1]
foreach($pair in @("dispatch:task-dispatch","checkpoint:checkpoint-concurrency","queue:ingestion-queue")){
 $env:GARD_E2E_DATABASE_URL="postgresql://gard_python_owner:${pass}@127.0.0.1:55433/gard_e2e_"+$pair.Split(':')[0]
 $file=$pair.Split(':')[1]
 node --test "tests/integration/$file.test.mjs"
}
```

[回放](baseline/replay/node.json)使用 Fastify 临时端口、真实 PG、固定时钟和仓储调用控制任务完成顺序。模拟下游，缩短空闲等待，Cookie 不落盘。用 `--record` 才覆盖样例。仅在主动更新基线时从根目录运行 `node backend/baseline/export.mjs G:\Agent-Demo`，只读访问旧库并更新 [摘要样例](baseline/node.json) 和清单。变更后应重新复核来源、时间和指针。
